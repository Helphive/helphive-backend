import { Request, Response } from "express";
import stripe from "../service-accounts/stripe";
import { sendNotification, storeNotification } from "../service-accounts/onesignal";
import UserModel from "../../dal/models/user.model";
import BookingModel from "../../dal/models/booking.model";
import PaymentModel from "../../dal/models/payment.model";
import PayoutModel from "../../dal/models/payout.model";
import { SUPPORT_EMAIL } from "../../config/config";
import Stripe from "stripe";
import RefundEmail from "../../emails/refundEmail";
import { describeBooking, formatMoney } from "../user-controllers/utils/booking.utils";
import { sendEmail } from "../../lib/email";
import { emitEvent } from "../../lib/events";
import log from "../../lib/logger";
import { refundTotals } from "../../lib/operations";
import {
	beginStripeDelivery,
	drainDelivery,
	stripeTaskDelivery,
	trackSideWork,
	trackWebhookWork,
	type WebhookDelivery,
} from "../../lib/webhookRecorder";
import { enqueueTask, taskId, taskRetryCount } from "../../lib/taskQueue";
import { recordChargeAssessment } from "../../lib/risk/stripeRisk";
import { recordDisputeEvent } from "./disputes.webhook";

const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET || "";
const connectedEndpointSecret = process.env.STRIPE_CONNECTED_WEBHOOK_SECRET || "";
const supportEmail = SUPPORT_EMAIL || "";

/**
 * The verified Stripe event, or null after answering. An empty signing secret would let anyone sign events (Stripe's
 * library accepts it), so a missing secret refuses every call instead.
 */
const verifyStripeEvent = (req: Request, res: Response, secret: string, name: string): Stripe.Event | null => {
	if (!secret) {
		log.error("stripe_webhook_secret_missing", `${name} is not set; refusing Stripe webhook calls.`);
		res.status(503).json({ message: "Webhook not configured." });
		return null;
	}
	const sig = req.headers["stripe-signature"];
	if (typeof sig !== "string" || !Buffer.isBuffer(req.body)) {
		res.status(400).json({ message: "Invalid signature." });
		return null;
	}
	try {
		return stripe.webhooks.constructEvent(req.body, sig, secret);
	} catch (err: any) {
		log.warn("stripe_webhook_signature_invalid", "Stripe webhook signature verification failed", {
			reason: err?.message,
		});
		res.status(400).json({ message: "Invalid signature." });
		return null;
	}
};

/**
 * Refund and payout events can arrive before this server has saved the refund or payout Stripe just created, so they
 * are handled a few seconds later.
 */
export const settleDelayMs = (type: string) => (/^(refund|payout)\./.test(type) ? 5000 : 0);

/**
 * Each verified event is recorded (webhookevents) with what came of it. An event id already processed is answered
 * 200 without running the handler again; every handler below was already safe to repeat, so this only saves work.
 * The handler runs in a Cloud Tasks call (handleStripeEventTask), not after the 200: with request-based CPU, work left
 * running after a response stalls (2026-12-03: a refund's push timed out two minutes later). Without Cloud Tasks it
 * runs here, as before.
 */
const dispatch = async (
	endpoint: "platform" | "connected",
	event: Stripe.Event,
	handle: (delivery: WebhookDelivery) => void,
) => {
	const delivery = await beginStripeDelivery(endpoint, event);
	// A redelivery only bumps the record's delivery count; its outcome stays what the first delivery recorded.
	if (!delivery.shouldProcess) return;
	const delayMs = settleDelayMs(event.type);
	try {
		const queued = await enqueueTask({
			path: "stripe-event",
			body: { endpoint, eventId: event.id, account: event.account ?? null },
			at: new Date(Date.now() + delayMs),
			// The name makes a task run once. A resend after a failed run must run again, and Cloud Tasks keeps a
			// used name blocked for up to a day, so that one goes unnamed.
			name: delivery.afterFailure ? undefined : taskId("stripe", endpoint, event.id),
		});
		if (queued !== "off") return;
	} catch (error) {
		log.warn("stripe_task_enqueue_failed", "Could not queue a Stripe event; handling it here", error);
	}
	const run = () => {
		try {
			handle(delivery);
		} catch (error) {
			delivery.finish("failed", { error });
		}
	};
	if (delayMs) setTimeout(run, delayMs).unref?.();
	else run();
};

const EVENT_ID = /^evt_[A-Za-z0-9]{1,250}$/;
/** Cloud Tasks backs off from 0.1 s, doubling: 12 tries ride out about 3 minutes of Stripe being unreachable. */
const STRIPE_FETCH_TRIES = 12;
const ACCOUNT_ID = /^acct_[A-Za-z0-9]{1,250}$/;

/**
 * POST /webhook/google-cloud-tasks/stripe-event { endpoint, eventId, account }: fetches the recorded event from Stripe
 * and runs its handler, answering only once the handler's work and its outcome are written. A record that cannot be
 * read or an event Stripe does not return is retried (503, up to 12 tries); a handler's failure is recorded on the
 * event and answered 200, as it was before (no retries).
 */
export const handleStripeEventTask = async (req: Request, res: Response) => {
	const { endpoint, eventId, account } = req.body ?? {};
	if ((endpoint !== "platform" && endpoint !== "connected") || typeof eventId !== "string" || !EVENT_ID.test(eventId))
		return res.status(200).json({ message: "missing or malformed event" });
	let delivery: WebhookDelivery;
	try {
		delivery = await stripeTaskDelivery(eventId);
	} catch (error) {
		log.warn(
			"stripe_task_record_failed",
			"Could not read a queued Stripe event's record; it will be retried",
			error,
		);
		return res.status(503).json({ message: "Could not read the event's record; retrying" });
	}
	if (!delivery.shouldProcess) return res.status(200).json({ message: "already processed" });
	let event: Stripe.Event;
	try {
		const stripeAccount = endpoint === "connected" && typeof account === "string" && ACCOUNT_ID.test(account);
		event = await stripe.events.retrieve(
			eventId,
			undefined,
			stripeAccount ? { stripeAccount: account } : undefined,
		);
	} catch (error) {
		if (taskRetryCount(req.headers["x-cloudtasks-taskretrycount"]) < STRIPE_FETCH_TRIES - 1) {
			log.warn("stripe_task_fetch_failed", "Stripe did not return a queued event; it will be retried", error);
			return res.status(503).json({ message: "Stripe did not return the event; retrying" });
		}
		log.error("stripe_task_fetch_failed", "Stripe did not return a queued event", error);
		delivery.finish("failed", { error });
		await drainDelivery(delivery);
		res.locals.taskFailed = true;
		return res.status(200).json({ message: "Stripe did not return the event" });
	}
	try {
		if (endpoint === "connected") handleConnectedEvent(event, delivery);
		else handlePlatformEvent(event, delivery);
	} catch (error) {
		delivery.finish("failed", { error });
	}
	await drainDelivery(delivery);
	return res.status(200).json({ message: "Stripe event processed" });
};

export const handleStripeWebhook = async (req: Request, res: Response) => {
	const event = verifyStripeEvent(req, res, endpointSecret, "STRIPE_WEBHOOK_SECRET");
	if (!event) return;

	await dispatch("platform", event, (delivery) => handlePlatformEvent(event, delivery));

	return res.status(200).json({ message: "Stripe webhook received" });
};

/** Runs the platform endpoint's handler for a verified event (also used by the console's replay). */
export const handlePlatformEvent = (event: Stripe.Event, delivery: WebhookDelivery) => {
	switch (event.type) {
		case "payment_intent.succeeded":
			trackWebhookWork(delivery, updatePaymentStatus(event.data.object.id, "completed"));
			// Stripe's risk assessment for the risk module: never throws, no effect on the outcome.
			trackSideWork(delivery, recordChargeAssessment(event.data.object, "succeeded"));
			break;
		case "payment_intent.payment_failed":
			// Recorded as an event only; the booking stays unpaid and the customer can try again, as before.
			trackWebhookWork(delivery, recordPaymentFailed(event.data.object));
			trackSideWork(delivery, recordChargeAssessment(event.data.object, "failed"));
			break;
		case "refund.updated": {
			const refund = event.data.object;
			if (refund.status === "succeeded") {
				trackWebhookWork(delivery, updateRefundStatus(refund, "succeeded"));
			} else if (refund.status === "failed") {
				trackWebhookWork(delivery, updateRefundStatus(refund, "failed"));
			} else if (refund.status === "canceled") {
				trackWebhookWork(delivery, updateRefundStatus(refund, "cancelled"));
			} else {
				delivery.finish("ignored", { note: `refund status ${refund.status}` });
			}
			break;
		}
		case "refund.failed":
			trackWebhookWork(delivery, updateRefundStatus(event.data.object, "failed"));
			break;
		// Card disputes (controllers/webhook-controllers/disputes.webhook.ts).
		case "charge.dispute.created":
		case "charge.dispute.updated":
		case "charge.dispute.funds_withdrawn":
		case "charge.dispute.funds_reinstated":
		case "charge.dispute.closed":
			trackWebhookWork(delivery, recordDisputeEvent(event));
			break;

		default:
			log.info("stripe_event_unhandled", `Unhandled Stripe event type ${event.type}`);
			delivery.finish("ignored");
	}
};

const updatePaymentStatus = async (
	paymentIntentId: string,
	status: "pending" | "completed" | "cancelled",
): Promise<string | void> => {
	try {
		// Stripe can deliver an event more than once; only the first transition notifies anyone.
		const payment = await PaymentModel.findOneAndUpdate(
			{ paymentIntentId, status: { $ne: status } },
			{ $set: { status, ...(status === "completed" ? { paidAt: new Date() } : {}) } },
			{ returnDocument: "after" },
		);
		if (!payment) {
			log.info("payment_not_found", `Payment with intent ID ${paymentIntentId} not found or already ${status}.`);
			return `payment not found or already ${status}`;
		}
		const booking = await BookingModel.findById(payment.bookingId);
		if (!booking) {
			log.error("booking_not_found", `Booking with ID ${payment.bookingId} not found.`);
			return "booking not found";
		}
		if (status === "completed") {
			const subjects = { userId: booking.userId, bookingId: booking._id, paymentId: payment._id };
			emitEvent({
				type: "payment.succeeded",
				actor: { type: "system" },
				subjects,
				properties: { amount: payment.amount },
			});
			emitEvent({
				type: "booking.paid",
				actor: { type: "system" },
				subjects,
				properties: { amount: payment.amount },
			});
		}
		await sendPaymentSucceededNotification(booking);
		await sendBookingNotification(payment.bookingId, booking);
		log.info("payment_status_updated", `Payment status updated to ${status} for intent ID ${paymentIntentId}.`);
	} catch (error) {
		log.error(
			"updating_payment_status_failed",
			`Error updating payment status for intent ID ${paymentIntentId}`,
			error,
		);
		throw error;
	}
};

const recordPaymentFailed = async (intent: Stripe.PaymentIntent): Promise<string | void> => {
	const payment = await PaymentModel.findOne({ paymentIntentId: intent.id }).select("_id bookingId").lean().exec();
	emitEvent({
		type: "payment.failed",
		actor: { type: "system" },
		subjects: { bookingId: payment?.bookingId ?? intent.metadata?.bookingId, paymentId: payment?._id },
		properties: {
			failureCode: intent.last_payment_error?.code ?? null,
			declineCode: intent.last_payment_error?.decline_code ?? null,
		},
	});
	return payment ? undefined : "payment not found";
};

const sendPaymentSucceededNotification = async (booking: InstanceType<typeof BookingModel>) => {
	const bookingId = (booking._id as any).toString();
	const userId = booking.userId.toString();
	try {
		const title = "Payment received";
		const message = `Your payment for the ${describeBooking(booking)} booking was successful. We are finding you a provider.`;
		await sendNotification({
			include_aliases: { external_id: [userId] },
			headings: { en: title },
			contents: { en: message },
			data: { screen: "BookingDetails", bookingId, type: "payment_succeeded" },
		});
		await storeNotification(title, message, userId, "BookingDetails", "payment_succeeded", bookingId);
	} catch (error: any) {
		log.error(
			"sending_payment_notification_failed",
			`Error sending payment notification for booking ID ${bookingId}`,
			error,
		);
	}
};

/** Tells available approved providers within 25 km about an open job (after payment, or when an admin reopens it). */
export const sendBookingNotification = async (bookingId: any, booking: InstanceType<typeof BookingModel>) => {
	try {
		// Only approved providers hear about new jobs; anyone else could not open or accept them anyway.
		const availableProviders = await UserModel.find({
			isProviderAvailable: true,
			"roles.Provider": true,
			providerStatus: "approved",
			// Suspension turns availability off; this also covers an update that raced it.
			suspended: { $ne: true },
		}).select("_id currentLocation");
		const providersInRadius = availableProviders.filter((provider) => {
			const distance = getDistanceFromLatLonInKm(
				booking.latitude,
				booking.longitude,
				provider.currentLocation?.latitude ?? 0,
				provider.currentLocation?.longitude ?? 0,
			);
			return distance <= 25;
		});

		if (providersInRadius.length === 0) {
			log.info(
				"no_providers_available",
				`No providers available within 25km radius for booking ID ${bookingId}.`,
			);
			return;
		}

		const providerIds = providersInRadius.map((provider) => (provider._id as any).toString());

		const title = "New job available";
		const message = `A ${describeBooking(booking)} job is available near you. Accept it before someone else does.`;

		await sendNotification({
			include_aliases: { external_id: providerIds },
			headings: { en: title },
			contents: { en: message },
			data: { screen: "AcceptOrder", bookingId: bookingId.toString(), type: "booking_created" },
		});
		for (const provider of providerIds) {
			await storeNotification(title, message, provider, "AcceptOrder", "booking_created", bookingId.toString());
		}
	} catch (error: any) {
		log.error(
			"sending_booking_notification_failed",
			`Error sending booking notification for booking ID ${bookingId} to available providers`,
			error,
		);
	}
};

function getDistanceFromLatLonInKm(latitude: number, longitude: number, latitude1: number, longitude1: number) {
	const R = 6371;
	const dLat = deg2rad(latitude1 - latitude);
	const dLon = deg2rad(longitude1 - longitude);
	const a =
		Math.sin(dLat / 2) * Math.sin(dLat / 2) +
		Math.cos(deg2rad(latitude)) * Math.cos(deg2rad(latitude1)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
	const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	const distance = R * c;
	return distance;
}

function deg2rad(deg: number) {
	return deg * (Math.PI / 180);
}

export const handleStripeConnectedPayoutsWebhook = async (req: Request, res: Response) => {
	const event = verifyStripeEvent(req, res, connectedEndpointSecret, "STRIPE_CONNECTED_WEBHOOK_SECRET");
	if (!event) return;

	await dispatch("connected", event, (delivery) => handleConnectedEvent(event, delivery));

	return res.status(200).json({ message: "Stripe webhook received" });
};

/** Runs the connected-accounts endpoint's handler for a verified event (also used by the console's replay). */
export const handleConnectedEvent = (event: Stripe.Event, delivery: WebhookDelivery) => {
	switch (event.type) {
		case "payout.paid":
			trackWebhookWork(delivery, updatePayoutStatus(event.data.object.id, "paid"));
			break;

		case "payout.failed":
			trackWebhookWork(delivery, updatePayoutStatus(event.data.object.id, "failed"));
			break;

		case "payout.canceled":
			trackWebhookWork(delivery, updatePayoutStatus(event.data.object.id, "cancelled"));
			break;

		default:
			log.info("stripe_event_unhandled", `Unhandled Stripe event type ${event.type}`);
			delivery.finish("ignored");
	}
};

const updatePayoutStatus = async (
	payoutId: string,
	status: "paid" | "failed" | "cancelled",
): Promise<string | void> => {
	try {
		// The payout record is written just after Stripe creates the payout: dispatch handles payout events 5 s late
		// (settleDelayMs) so it exists.
		// One atomic transition per status. Failed and cancelled are final, so a redelivered event can never credit
		// the balance twice.
		const now = new Date();
		const previous = await PayoutModel.findOneAndUpdate(
			{ payoutId, status: { $nin: ["failed", "cancelled", status] } },
			{ $set: { status, ...(status === "paid" ? { paidAt: now } : { failedAt: now }) } },
			{ returnDocument: "before" },
		);
		if (!previous) {
			log.info("payout_not_found", `Payout ${payoutId} not found or already ${status}.`);
			return `payout not found or already ${status}`;
		}
		if (status === "failed" || status === "cancelled") {
			await UserModel.updateOne({ _id: previous.userId }, { $inc: { availableBalance: previous.amount } });
		}
		emitEvent({
			type: status === "paid" ? "payout.paid" : "payout.failed",
			actor: { type: "system" },
			subjects: { providerId: previous.userId as any, payoutId: previous._id },
			properties: status === "paid" ? { amount: previous.amount } : { status, amount: previous.amount },
		});

		if (status === "paid") {
			await sendPayoutPaidNotification(previous.userId.toString(), previous.amount);
		}
	} catch (error) {
		log.error("updating_payout_status_failed", `Error updating payout status for payout ID ${payoutId}`, error);
		throw error;
	}
};

const sendPayoutPaidNotification = async (userId: string, amount: number) => {
	try {
		const title = "Payout sent";
		const message = `Your ${formatMoney(amount)} payout has been paid to your bank account.`;
		await sendNotification({
			include_aliases: { external_id: [userId] },
			headings: { en: title },
			contents: { en: message },
			data: { screen: "Earnings", type: "payout_paid" },
		});
		await storeNotification(title, message, userId, "Earnings", "payout_paid");
	} catch (error) {
		log.error(
			"sending_payout_notification_failed",
			`Error sending payout notification for user ID ${userId}`,
			error,
		);
	}
};

const updateRefundStatus = async (
	refund: Stripe.Refund,
	status: "pending" | "succeeded" | "failed" | "cancelled",
): Promise<string | void> => {
	try {
		// The refund is saved just after Stripe creates it: dispatch handles refund events 5 s late (settleDelayMs).
		if (typeof refund.id !== "string" || !refund.id) return "refund without id";
		// The latest refund is in the top-level fields; an admin's earlier partial refunds are only in `refunds`.
		const payment = await PaymentModel.findOne({
			$or: [{ refundId: refund.id }, { "refunds.refundId": refund.id }],
		});
		if (!payment) {
			log.error("refund_not_found", `Refund with ID ${refund.id} not found.`);
			return "refund not found";
		}
		const entry = payment.refunds?.find((item) => item.refundId === refund.id);
		const isLatest = payment.refundId === refund.id;
		// Stripe may redeliver refund.updated; only notify on the first transition to succeeded.
		const previousStatus = entry ? entry.status : payment.refundStatus;
		if (entry) entry.status = status;
		if (isLatest) {
			payment.refundStatus = status;
			// With admin refunds the top-level amount is the total refunded; otherwise this refund's amount, as before.
			payment.refundAmount = entry ? refundTotals(payment).committedCents / 100 : refund.amount / 100;
			payment.refundCreated = new Date(refund.created * 1000);
			payment.destinationDetails = {
				type: refund.destination_details?.type,
			};
		}
		await payment.save();

		if (previousStatus !== status && (status === "succeeded" || status === "failed" || status === "cancelled")) {
			emitEvent({
				type: status === "succeeded" ? "refund.succeeded" : "refund.failed",
				actor: { type: "system" },
				subjects: { bookingId: payment.bookingId, paymentId: payment._id },
				properties:
					status === "succeeded" ? { amount: refund.amount / 100 } : { status, amount: refund.amount / 100 },
			});
		}

		if (status == "succeeded" && previousStatus !== "succeeded") {
			return await notifyRefundSucceeded(payment, refund.amount / 100, refund.id);
		}
	} catch (error) {
		log.error("updating_refund_status_failed", `Error updating refund status for refund ID ${refund.id}`, error);
		throw error;
	}
};

/**
 * Tells the customer a refund went through: the refund email (under the email policy) and the in-app notification.
 * Used by the refund webhook and by an admin refund Stripe confirms at once. Returns a note when it could not.
 */
export const notifyRefundSucceeded = async (
	payment: InstanceType<typeof PaymentModel>,
	amount: number,
	refundId: string,
): Promise<string | void> => {
	const booking = await BookingModel.findOne({ _id: payment.bookingId });
	if (!booking) {
		log.error("booking_not_found", `Booking with ID ${payment.bookingId} not found.`);
		return "booking not found";
	}
	const user = await UserModel.findOne({ _id: booking.userId });
	if (!user) {
		log.error("user_not_found", `User with ID ${booking.userId} not found.`);
		return "user not found";
	}
	await sendRefundEmail(user, payment, amount, refundId);
	await sendRefundNotification(String(user._id), booking, amount);
};

/** Refund notice. Skipped (and recorded) for addresses the recipient policy blocks, such as the demo customer. */
const sendRefundEmail = async (
	user: InstanceType<typeof UserModel>,
	payment: InstanceType<typeof PaymentModel>,
	amount: number,
	refundId: string,
) => {
	const result = await sendEmail({
		template: "refund",
		from: `Helphive <${supportEmail}>`,
		to: user.email,
		subject: "A Payment was Refunded to your Account",
		react: RefundEmail({
			bookingId: `#${payment.bookingId.toString().slice(-6).toUpperCase()}`,
			refundAmount: amount,
			refundId: `#${refundId.slice(-6).toUpperCase()}`,
			refundCreated: payment.refundCreated || new Date(),
			refundStatus: "succeeded",
			destinationAccountType: payment.destinationDetails.type,
		}),
		userId: String(user._id),
	});
	if (result.status === "failed")
		log.error("sending_refund_email_failed", "Error sending refund email", { error: result.error });
};

const sendRefundNotification = async (userId: string, booking: any, refundAmount: number) => {
	const bookingId = booking._id.toString();
	try {
		const title = `${formatMoney(refundAmount)} refunded`;
		const message =
			booking.status === "cancelled"
				? `Your ${describeBooking(booking)} booking was cancelled and ${formatMoney(refundAmount)} was refunded to your original payment method.`
				: `${formatMoney(refundAmount)} for your ${describeBooking(booking)} booking was refunded to your original payment method.`;
		await sendNotification({
			include_aliases: { external_id: [userId] },
			headings: { en: title },
			contents: { en: message },
			data: { screen: "BookingDetails", bookingId, type: "payment_refunded" },
		});
		await storeNotification(title, message, userId, "BookingDetails", "payment_refunded", bookingId);
	} catch (error) {
		log.error(
			"sending_refund_notification_failed",
			`Error sending refund notification for booking ID ${bookingId}`,
			error,
		);
	}
};
