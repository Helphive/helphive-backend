import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import mongoose from "mongoose";
import { modelFiles } from "../scripts/create-indexes";

// The deploy's "Indexes" step must cover every model: it finds them by file, never from a hand-kept list.
test("the index script loads every model file and so every model", () => {
	const dir = path.join(__dirname, "..", "dal", "models");
	const expected = fs.readdirSync(dir).filter((f) => f.endsWith(".model.ts"));
	assert.deepEqual(
		modelFiles()
			.map((f) => path.basename(f))
			.sort(),
		expected.sort(),
	);
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- models register themselves on load
	for (const file of modelFiles()) require(file);
	assert.ok(Object.keys(mongoose.models).length >= 42, `${Object.keys(mongoose.models).length} models`);
});

test("production builds indexes in the deploy step, not at start-up", () => {
	const docs = fs.readFileSync(path.join(__dirname, "..", "docs", "infrastructure.md"), "utf8");
	assert.match(docs, /node \/app\/dist\/scripts\/create-indexes\.js --apply/);
	assert.match(docs, /`MONGOOSE_AUTO_INDEX` \(`false`\)/);
});
