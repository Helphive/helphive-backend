// Run with: npx ts-node tests/retention.test.ts
// Operational records expire a year after their date, business events and the admin audit log after two years
// (dal/models/retention.ts).
import test from "node:test";
import assert from "node:assert/strict";
import type { Model } from "mongoose";
import { HISTORY_RECORD_TTL_SECONDS, OPERATIONAL_RECORD_TTL_SECONDS } from "../dal/models/retention";
import WebhookEventModel from "../dal/models/webhookEvent.model";
import TaskRunModel from "../dal/models/taskRun.model";
import { RiskChargeModel, RiskHitModel, RiskObservationModel } from "../dal/models/risk.model";
import { ReleaseModel } from "../dal/models/obsOps.model";
import EventModel from "../dal/models/event.model";
import AuditLogModel from "../dal/models/auditLog.model";

const ttlOf = (model: Model<any>) =>
	model.schema
		.indexes()
		.filter(([, options]) => options?.expireAfterSeconds !== undefined)
		.map(([keys, options]) => ({ keys, seconds: options.expireAfterSeconds }));

test("the cutoffs are one year and two years", () => {
	assert.equal(OPERATIONAL_RECORD_TTL_SECONDS, 365 * 24 * 60 * 60);
	assert.equal(HISTORY_RECORD_TTL_SECONDS, 2 * 365 * 24 * 60 * 60);
});

test("operational records expire a year after their date", () => {
	const expected: [Model<any>, string][] = [
		[WebhookEventModel, "receivedAt"],
		[TaskRunModel, "receivedAt"],
		[RiskHitModel, "at"],
		[RiskChargeModel, "at"],
		[RiskObservationModel, "at"],
		[ReleaseModel, "lastSeenAt"],
	];
	for (const [model, field] of expected) {
		assert.deepEqual(
			ttlOf(model),
			[{ keys: { [field]: 1 }, seconds: OPERATIONAL_RECORD_TTL_SECONDS }],
			model.modelName,
		);
	}
});

test("business events and the admin audit log expire two years after their date", () => {
	for (const model of [EventModel, AuditLogModel]) {
		assert.deepEqual(ttlOf(model), [{ keys: { at: 1 }, seconds: HISTORY_RECORD_TTL_SECONDS }], model.modelName);
	}
});
