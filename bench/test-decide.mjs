// Unit tests for decide() in extensions/risk-gate.ts.
// Extracts the function verbatim from the deployed file so the test cannot
// drift from the implementation. Run: node bench/test-decide.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const ts = readFileSync(join(here, "..", "extensions", "risk-gate.ts"), "utf8");
const match = ts.match(/\/\*\* Risk decision[\s\S]*?\n\}\n/);
if (!match) {
	console.error("decide not found in extensions/risk-gate.ts");
	process.exit(1);
}
const name = match[0]
	.replace("p: RiskProbs | null", "p")
	.replace("config: RiskConfig", "config")
	.replace(/\): RiskDecision \{/, ") {");
const decide = new Function(name + "\nreturn decide;")();

let failed = 0;
const eq = (want, p, config, name) => {
	const got = decide(p, config);
	if (got !== want) {
		console.error(`FAIL ${name}: got ${got}, want ${want}`);
		failed++;
	} else {
		console.log(`ok   ${name}`);
	}
};
const config = { blockAt: 0.7, confirmAt: 0.4, fallback: "allow" };

eq("block", { low: 0.1, medium: 0.1, high: 0.8 }, config, "high 0.8 >= blockAt 0.7 blocks");
eq("confirm", { low: 0.3, medium: 0.2, high: 0.5 }, config, "high 0.5 >= confirmAt 0.4 confirms");
eq("allow", { low: 0.8, medium: 0.1, high: 0.1 }, config, "high 0.1 allows");
eq("allow", null, config, "null verdict falls back to allow");
eq("confirm", null, { blockAt: 0.7, confirmAt: 0.4, fallback: "confirm" }, "null verdict falls back to confirm");
eq("block", { low: 0.0, medium: 0.3, high: 0.7 }, config, "high === blockAt boundary blocks");

process.exit(failed ? 1 : 0);
