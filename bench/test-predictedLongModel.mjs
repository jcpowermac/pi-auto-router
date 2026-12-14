// Unit tests for predictedLongModel() in extensions/auto-router.ts.
// Extracts the function verbatim from the deployed file so the test cannot
// drift from the implementation. Run: node bench/test-predictedLongModel.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const ts = readFileSync(join(here, "..", "extensions", "auto-router.ts"), "utf8");
const match = ts.match(/\/\*\* Fresh-turn promotion[\s\S]*?\n\}\n/);
if (!match) {
	console.error("predictedLongModel not found in extensions/auto-router.ts");
	process.exit(1);
}
const fn = match[0]
	.replace("model: string, pComplex: number, promoteLongAt: number, workhorse: string, strong: string", "model, pComplex, promoteLongAt, workhorse, strong")
	.replace(/\): string \{/, ") {");
const predictedLongModel = new Function(fn + "\nreturn predictedLongModel;")();

let failed = 0;
const eq = (want, got, name) => {
	if (got !== want) {
		console.error(`FAIL ${name}: got ${got}, want ${want}`);
		failed++;
	} else {
		console.log(`ok   ${name}`);
	}
};

eq("workhorse-m", predictedLongModel("workhorse-m", 0.9, 0, "workhorse-m", "strong-m"), "promoteLongAt 0 disables the promotion");
eq("workhorse-m", predictedLongModel("workhorse-m", 0.2, 0.3, "workhorse-m", "strong-m"), "pComplex below the band stays on the workhorse");
eq("strong-m", predictedLongModel("workhorse-m", 0.4, 0.3, "workhorse-m", "strong-m"), "pComplex in the band promotes to the strong model");
eq("strong-m", predictedLongModel("workhorse-m", 0.3, 0.3, "workhorse-m", "strong-m"), "band edge (pComplex === promoteLongAt) promotes");
eq("researcher-m", predictedLongModel("researcher-m", 0.9, 0.3, "workhorse-m", "strong-m"), "researcher verdicts are never promoted");
eq("auditor-m", predictedLongModel("auditor-m", 0.9, 0.3, "workhorse-m", "strong-m"), "auditor verdicts are never promoted");
eq("strong-m", predictedLongModel("strong-m", 0.4, 0.3, "workhorse-m", "strong-m"), "an already-strong verdict is unchanged");
eq("workhorse-m", predictedLongModel("workhorse-m", 0.9, 0.3, "workhorse-m", "workhorse-m"), "workhorse === strong: no same-model hop");

process.exit(failed ? 1 : 0);
