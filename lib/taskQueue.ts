// Work that would otherwise run after a response is sent becomes a Cloud Tasks call back to this server, so it runs
// inside a request. Cloud Run's CPU here is request-based: an instance gets almost no CPU between requests, and
// background work then stalls until its connections drop (Stripe refund handling and risk evaluations failed that way).
import { GOOGLE_CLOUD_TASKS_QUEUE_PATH, SERVER_BASE_URL } from "../config/config";

export type EnqueueResult = "queued" | "exists" | "off";

/** gRPC ALREADY_EXISTS: a task with this name was created recently, so this work is already on its way. */
const ALREADY_EXISTS = 6;

/** Cloud Tasks names allow letters, digits, hyphens and underscores, up to 500 characters. */
export const taskId = (...parts: string[]) =>
	parts
		.join("-")
		.replace(/[^A-Za-z0-9_-]/g, "_")
		.slice(0, 400);

/**
 * Queues POST /webhook/google-cloud-tasks/<path> with this JSON body at `at`. A name makes it run once: a second call
 * with the same name answers "exists". "off" when Cloud Tasks is not configured (local runs, tests): the caller then
 * does the work itself. Throws when Cloud Tasks refuses the task.
 */
export const enqueueTask = async (input: {
	path: string;
	body: Record<string, unknown>;
	at?: Date;
	name?: string;
}): Promise<EnqueueResult> => {
	if (!process.env.GOOGLE_CLOUD_TASKS_SECRET) return "off";
	// Loaded lazily so tests and scripts that never queue do not build a Cloud Tasks client.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const { googleCloudTasks } = require("../controllers/service-accounts/cloud-tasks");
	try {
		await googleCloudTasks.createTask({
			parent: GOOGLE_CLOUD_TASKS_QUEUE_PATH,
			task: {
				...(input.name ? { name: `${GOOGLE_CLOUD_TASKS_QUEUE_PATH}/tasks/${input.name}` } : {}),
				httpRequest: {
					httpMethod: "POST",
					url: `${SERVER_BASE_URL}/webhook/google-cloud-tasks/${input.path}`,
					body: Buffer.from(JSON.stringify(input.body)).toString("base64"),
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${process.env.GOOGLE_CLOUD_TASKS_SECRET}`,
					},
				},
				...(input.at ? { scheduleTime: { seconds: Math.ceil(input.at.getTime() / 1000) } } : {}),
			},
		});
		return "queued";
	} catch (error) {
		if ((error as { code?: unknown })?.code === ALREADY_EXISTS) return "exists";
		throw error;
	}
};

/** Cloud Tasks retries a call that answered 5xx; this is how many times it already did (0 on the first call). */
export const taskRetryCount = (header: unknown) => {
	const value = Number(typeof header === "string" ? header : "");
	return Number.isFinite(value) && value >= 0 ? value : 0;
};
