// Creates the indexes every model declares. Never drops or changes an existing index. In production this runs as the
// Cloud Build "Indexes" step, from the new image and before it is deployed (Cloud Run has MONGOOSE_AUTO_INDEX=false);
// a failure stops that deploy.
//
//   node dist/scripts/create-indexes.js          dry run: lists declared indexes missing from the database
//   node dist/scripts/create-indexes.js --apply  creates them; exits 1 if any model's indexes could not be created
//
// Reads DATABASE_URI from APP_SECRETS (Cloud Build passes helphive-secrets) or, locally, from .env.
import "../config/loadSecrets";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ quiet: true });

const MODELS_DIR = path.join(__dirname, "..", "dal", "models");

/** Every model file, so a new model can never be left out (this runs from scripts/*.ts and from dist/scripts/*.js). */
export const modelFiles = (dir = MODELS_DIR) =>
	fs
		.readdirSync(dir)
		.filter((file) => /\.model\.(ts|js)$/.test(file) && !file.endsWith(".d.ts"))
		.map((file) => path.join(dir, file));

// Two indexes on the same keys differ by collation (the case-insensitive *_ci search indexes sit beside the plain ones).
const keyOf = (spec: Record<string, unknown>, collation?: { locale?: string; strength?: number } | null) =>
	JSON.stringify(spec) + (collation?.locale ? `|${collation.locale}/${collation.strength ?? 3}` : "");

const main = async () => {
	const apply = process.argv.includes("--apply");
	if (!process.env.DATABASE_URI) throw new Error("DATABASE_URI is not set.");
	mongoose.set("autoIndex", false);
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- models register themselves on load
	for (const file of modelFiles()) require(file);
	await mongoose.connect(process.env.DATABASE_URI);
	const models = Object.values(mongoose.models);
	const failed: string[] = [];
	for (const model of models) {
		try {
			const existing = await model.collection.indexes().catch(() => []);
			const existingKeys = new Set(existing.map((index) => keyOf(index.key, index.collation as any)));
			const missing = model.schema
				.indexes()
				.filter(([spec, options]) => !existingKeys.has(keyOf(spec, (options as any)?.collation)));
			console.log(`${model.collection.collectionName}: ${missing.length} missing`);
			for (const [spec, options] of missing) console.log(`  ${keyOf(spec)} ${JSON.stringify(options ?? {})}`);
			if (apply && missing.length) await model.createIndexes();
		} catch (error) {
			failed.push(model.modelName);
			console.error(`${model.modelName}: ${error instanceof Error ? error.message : error}`);
		}
	}
	console.log(`Indexes checked for ${models.length} models; ${failed.length} failed.`);
	if (!apply) console.log("\nDry run: run again with --apply to create them.");
	await mongoose.disconnect();
	if (failed.length) process.exit(1);
};

if (require.main === module) {
	main().catch(async (error) => {
		console.error(error instanceof Error ? error.message : error);
		await mongoose.disconnect().catch(() => undefined);
		process.exit(1);
	});
}
