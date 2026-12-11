// Unit tests for isSteering() in extensions/auto-router.ts.
// Extracts the function verbatim from the deployed file so the test cannot
// drift from the implementation. Run: node bench/test-isSteering.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const ts = readFileSync(join(here, "..", "extensions", "auto-router.ts"), "utf8");
const match = ts.match(/\/\*\* Steering[\s\S]*?\n\}\n/);
if (!match) {
	console.error("isSteering not found in extensions/auto-router.ts");
	process.exit(1);
}
const name = match[0]
	.replace("messages: readonly Message[]", "messages")
	.replace(/\): boolean \{/, ") {");
const isSteering = new Function(name + "\nreturn isSteering;")();

let failed = 0;
const eq = (want, messages, name) => {
	const got = isSteering(messages);
	if (got !== want) {
		console.error(`FAIL ${name}: got ${got}, want ${want}`);
		failed++;
	} else {
		console.log(`ok   ${name}`);
	}
};
const u = () => ({ role: "user", content: "x" });
const a = () => ({ role: "assistant", content: "y" });
const s = () => ({ role: "system", content: "z" });
const t = () => ({ role: "toolResult" });

eq(false, [s(), u()], "first message of session is fresh");
eq(false, [s(), u(), a(), u()], "message after a completed turn is fresh");
eq(true, [s(), u(), t(), u()], "steering mid-turn (no reply since last user message)");
eq(true, [s(), u(), u()], "two user messages without an assistant reply is steering");
eq(true, [s(), u(), t(), s(), u()], "steering with system noise in between");
eq(false, [s(), u(), t(), a(), u()], "message after a completed tool-loop turn is fresh");
eq(true, [s(), u(), a(), t(), u()], "steering while a tool loop is underway is steering, not fresh");

process.exit(failed ? 1 : 0);
