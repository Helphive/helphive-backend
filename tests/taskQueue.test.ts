import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { enqueueTask, taskId, taskRetryCount } from "../lib/taskQueue";
import { drainDelivery, trackSideWork, trackWebhookWork, type WebhookDelivery } from "../lib/webhookRecorder";
import { evaluationTaskFor, QUEUE_DELAY_MS, RISK_TASK_WINDOW_MS } from "../lib/risk/engine";

// Work that used to run after a response now runs in a Cloud Tasks call (lib/taskQueue.ts).

process.env.STRIPE_SECRET_KEY ??= "sk_test_unit_only";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- after the key: the controller builds a Stripe client
const { settleDelayMs } = require("../controllers/webhook-controllers/stripe.controller");

test("task names keep only the characters Cloud Tasks allows", () => {
	assert.equal(taskId("stripe", "platform", "evt_1AbC"), "stripe-platform-evt_1AbC");
	assert.equal(taskId("a.b", "c/d"), "a_b-c_d");
	assert.ok(taskId("x".repeat(600)).length <= 400);
});

test("without Cloud Tasks configured nothing is queued, so the caller does the work itself", async () => {
	const saved = process.env.GOOGLE_CLOUD_TASKS_SECRET;
	delete process.env.GOOGLE_CLOUD_TASKS_SECRET;
	try {
		assert.equal(await enqueueTask({ path: "stripe-event", body: {} }), "off");
	} finally {
		if (saved !== undefined) process.env.GOOGLE_CLOUD_TASKS_SECRET = saved;
	}
});

test("the retry count header: missing or junk is the first attempt", () => {
	assert.equal(taskRetryCount(undefined), 0);
	assert.equal(taskRetryCount("abc"), 0);
	assert.equal(taskRetryCount("2"), 2);
});

test("one risk task per person per window, run after the window ends", () => {
	const start = 1_700_000_000_000 - (1_700_000_000_000 % RISK_TASK_WINDOW_MS);
	const first = evaluationTaskFor("6787e2d442ab0a76f2fea91c", start + 1_000);
	const later = evaluationTaskFor("6787e2d442ab0a76f2fea91c", start + RISK_TASK_WINDOW_MS - 1);
	assert.equal(first.name, later.name, "a burst within the window is evaluated once");
	assert.equal(first.at.getTime(), start + RISK_TASK_WINDOW_MS + QUEUE_DELAY_MS);
	assert.notEqual(evaluationTaskFor("6787e2d442ab0a76f2fea91c", start + RISK_TASK_WINDOW_MS).name, first.name);
});

test("refund and payout events are handled 5 s late; the rest at once", () => {
	assert.equal(settleDelayMs("refund.updated"), 5000);
	assert.equal(settleDelayMs("payout.paid"), 5000);
	assert.equal(settleDelayMs("payment_intent.succeeded"), 0);
	assert.equal(settleDelayMs("charge.dispute.created"), 0);
});

test("a task run waits for the handler's work, side work and the outcome written after it", async () => {
	const order: string[] = [];
	const delivery: WebhookDelivery = {
		shouldProcess: true,
		pending: [],
		finish: (outcome) => {
			delivery.pending!.push(
				new Promise<void>((r) => setTimeout(() => (order.push(`recorded ${outcome}`), r()), 5)),
			);
		},
	};
	trackWebhookWork(delivery, new Promise((r) => setTimeout(() => (order.push("work"), r("ok")), 5)));
	trackSideWork(delivery, Promise.reject(new Error("side work never fails the outcome")));
	await drainDelivery(delivery);
	assert.deepEqual(order, ["work", "recorded processed"]);
});

test("both task routes check the Cloud Tasks secret and are recorded", () => {
	const route = fs.readFileSync(
		path.join(__dirname, "..", "routes", "webhook-routes", "cloudtasks.route.ts"),
		"utf8",
	);
	for (const name of ["stripe-event", "risk-evaluate"]) {
		const start = route.indexOf(`"/${name}"`);
		assert.ok(start > 0, `${name} is mounted`);
		const chain = route.slice(start, route.indexOf(");", start));
		assert.match(chain, new RegExp(`recordTaskRun\\("${name}"\\)[\\s\\S]*verifyHeader`));
	}
});

test("a task that answers 200 but sets res.locals.taskFailed is recorded as failed", async () => {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const TaskRunModel = require("../dal/models/taskRun.model").default;
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const { recordTaskRun } = require("../lib/webhookRecorder");
	const recorded: any[] = [];
	const original = TaskRunModel.create;
	TaskRunModel.create = (doc: any) => (recorded.push(doc), Promise.resolve(doc));
	try {
		const finish: Array<() => void> = [];
		for (const failed of [true, false]) {
			const res: any = { statusCode: 200, locals: failed ? { taskFailed: true } : {}, json: (b: unknown) => b };
			res.on = (_: string, fn: () => void) => finish.push(fn);
			recordTaskRun("risk-evaluate")({ headers: {}, body: {} }, res, () => undefined);
			res.json({ message: "Risk evaluation done" });
		}
		finish.forEach((fn) => fn());
		assert.deepEqual(
			recorded.map((doc) => doc.outcome),
			["failed", "processed"],
		);
	} finally {
		TaskRunModel.create = original;
	}
});
