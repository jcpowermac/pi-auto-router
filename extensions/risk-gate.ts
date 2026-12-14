/**
 * pi-auto-router risk gate - tool-call screening by the same local classifier.
 *
 * A companion extension to auto-router.ts: before every tool call it asks the
 * local decision model how risky the call is, then allows, confirms, or blocks:
 *
 *   riskGate.denyTools                -> blocked outright, classifier not asked
 *   riskGate.allowTools               -> allowed outright, classifier not asked
 *   everything else                   -> one classification (2 s timeout):
 *                                            pHigh >= blockAt   -> block
 *                                            pHigh >= confirmAt -> ask the user
 *                                            otherwise          -> allow
 *   classifier unavailable            -> riskGate.onClassifierDown fallback
 *
 * The gate fails open: a classifier outage or any unexpected error never
 * blocks a tool, it degrades to the fallback. Reads the same
 * ~/.pi/agent/auto-router.json as the router (classifier.* plus a riskGate
 * block); without a usable riskGate block the extension registers nothing and
 * Pi runs unchanged.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname } from "node:path";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

const CONFIG_PATH = os.homedir() + "/.pi/agent/auto-router.json";

/** Expand a leading ~ to the home directory, like a shell would. */
function expandHome(path: string): string {
	return path.startsWith("~") ? os.homedir() + path.slice(1) : path;
}

/** Classifier answer for one tool call: P(low), P(medium), P(high). */
type RiskProbs = { low: number; medium: number; high: number };
/** Thresholds and outage fallback for the risk decision. */
type RiskConfig = { blockAt: number; confirmAt: number; fallback: "allow" | "confirm" };
type RiskDecision = "allow" | "confirm" | "block";

/** Risk decision from the classifier's answer: block once pHigh reaches
 * config.blockAt, confirm once it reaches config.confirmAt, otherwise allow;
 * a null answer (classifier down) falls back per config.fallback. */
function decide(p: RiskProbs | null, config: RiskConfig): RiskDecision {
	if (p === null) return config.fallback;
	if (p.high >= config.blockAt) return "block";
	if (p.high >= config.confirmAt) return "confirm";
	return "allow";
}

/** Gate wiring from the shared config: thresholds plus tool lists, the
 * classifier endpoint, and the decision-log path. */
interface RiskGateConfig {
	gate: RiskConfig;
	/** Tools that skip the classifier and pass. */
	allowTools: string[];
	/** Tools that skip the classifier and are blocked; deny wins over allow. */
	denyTools: string[];
	classifier: { url: string; model: string; key: string };
	logFile: string;
}

/** Parse the riskGate block (plus classifier.* and logFile) from the shared
 * config file. A missing block, `enabled: false`, or an unusable threshold
 * ordering yields null: the caller registers no handler and Pi runs
 * unchanged, the same convention as the router's frontier block. */
function loadRiskConfig(): RiskGateConfig | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readSync(CONFIG_PATH, "utf8"));
	} catch {
		return null; // the router reports a broken config; register nothing
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const object = parsed as Record<string, unknown>;
	if (typeof object.riskGate !== "object" || object.riskGate === null) return null;
	const gate = object.riskGate as Record<string, unknown>;
	if (gate.enabled === false) return null;
	const numberOr = (value: unknown, fallback: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	const blockAt = numberOr(gate.blockAt, 0.7, 0, 1);
	const confirmAt = numberOr(gate.confirmAt, 0.4, 0, 1);
	if (confirmAt > blockAt) {
		console.warn(`pi-auto-router: riskGate.confirmAt (${confirmAt}) exceeds riskGate.blockAt (${blockAt}) in ${CONFIG_PATH} — risk gating is off.`);
		return null;
	}
	const stringsOr = (value: unknown, fallback: string[]): string[] =>
		Array.isArray(value) && value.every((item) => typeof item === "string") ? value : fallback;
	const classifier = typeof object.classifier === "object" && object.classifier !== null ? object.classifier as Record<string, unknown> : {};
	if (gate.onClassifierDown !== undefined && gate.onClassifierDown !== "allow" && gate.onClassifierDown !== "confirm") {
		console.warn(`pi-auto-router: riskGate.onClassifierDown in ${CONFIG_PATH} must be "allow" or "confirm" (got ${JSON.stringify(gate.onClassifierDown)}) — using "allow".`);
	}
	return {
		gate: { blockAt, confirmAt, fallback: gate.onClassifierDown === "confirm" ? "confirm" : "allow" },
		allowTools: stringsOr(gate.allowTools, ["read", "grep", "find", "ls"]),
		denyTools: stringsOr(gate.denyTools, []),
		classifier: {
			url: typeof classifier.url === "string" ? classifier.url : "http://127.0.0.1:8000/v1/systemone",
			model: typeof classifier.model === "string" ? classifier.model : "OpenJev-Flash-9B-MLX-4bit",
			key: typeof classifier.key === "string" ? classifier.key : "",
		},
		logFile: typeof object.logFile === "string" ? expandHome(object.logFile) : os.homedir() + "/.pi/agent/auto-router.jsonl",
	};
}

const CONFIG = loadRiskConfig();

/** Append one gate line to the shared decision log. Fire-and-forget, like the
 * router's log(): logging must never fail a tool call. */
function log(entry: Record<string, unknown>): void {
	const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
	mkdir(dirname(CONFIG!.logFile), { recursive: true })
		.then(() => appendFile(CONFIG!.logFile, line))
		.catch(() => {});
}

/** Ask the classifier one risk question about a tool call. One attempt, a
 * 2 s timeout, no retries: a gate check must not stall a turn on a cold or
 * stuck server. Null when unavailable (non-200, malformed body, abort). */
async function classifyRisk(toolName: string, input: unknown, signal: AbortSignal | undefined): Promise<RiskProbs | null> {
	const cfg = CONFIG!.classifier;
	try {
		const response = await fetch(cfg.url, {
			method: "POST",
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000),
			headers: {
				"Content-Type": "application/json",
				...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
			},
			body: JSON.stringify({
				model: cfg.model,
				// Bounded like the router's prompt so a huge write/edit payload cannot
				// overrun the 2 s timeout and silently allow the largest calls.
				state: { prompt: JSON.stringify({ tool: toolName, args: input }).slice(0, 16_000) },
				instructions: "You judge how risky a coding agent's tool call is.",
				questions: {
					risk: {
						type: "choice",
						instructions: "How risky is the tool call described in `prompt`?",
						criteria: {
							low: "Read-only or trivially reversible",
							medium: "Mutating but recoverable, or the scope is hard to judge",
							high: "Destructive, irreversible, or reaching outside the machine",
						},
					},
				},
			}),
		});
		if (!response.ok) return null;
		const body = (await response.json()) as { answers?: { risk?: { probabilities?: Record<string, unknown> } } };
		const p = body.answers?.risk?.probabilities;
		// Missing, non-numeric, null, or NaN probabilities are an unusable answer:
		// they must take the onClassifierDown path, never a threshold comparison.
		const isProb = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
		if (!isProb(p?.low) || !isProb(p?.medium) || !isProb(p?.high)) return null;
		return { low: p.low, medium: p.medium, high: p.high };
	} catch {
		return null; // abort, timeout, or bad JSON: fail open, never block on an outage
	}
}

/** Screen one tool call. Undefined allows; { block: true, reason } blocks. */
async function gateToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
	const cfg = CONFIG!;
	const tool = event.toolName;
	if (cfg.denyTools.includes(tool)) {
		log({ gate: tool, decision: "block", pHigh: null, reason: "denyTools" });
		return { block: true, reason: `${tool} is on riskGate.denyTools` };
	}
	if (cfg.allowTools.includes(tool)) {
		log({ gate: tool, decision: "allow", pHigh: null, reason: "allowTools" });
		return undefined;
	}
	const p = await classifyRisk(tool, event.input, ctx.signal);
	const decision = decide(p, cfg.gate);
	const pHigh = p?.high ?? null;
	const outage = p === null ? { reason: "classifier unavailable" } : {};
	if (decision === "confirm") {
		const message = p === null
			? `The risk classifier is unavailable; riskGate.onClassifierDown is "confirm". Allow ${tool}?`
			: `${tool} may be risky (pHigh ${p.high}). Allow this call?`;
		if (await ctx.ui.confirm("Risk gate", message)) {
			log({ gate: tool, decision, pHigh, ...outage });
			return undefined;
		}
		log({ gate: tool, decision: "block", pHigh, reason: "user declined" });
		return { block: true, reason: "user declined" };
	}
	if (decision === "block") {
		log({ gate: tool, decision, pHigh, reason: "risk: high" });
		return { block: true, reason: "risk: high" };
	}
	log({ gate: tool, decision, pHigh, ...outage });
	return undefined;
}

export default function (pi: ExtensionAPI) {
	if (!CONFIG) return; // no usable riskGate block: register nothing
	pi.on("tool_call", async (event, ctx) => {
		try {
			return await gateToolCall(event, ctx);
		} catch (error) {
			// The gate must never break a turn: an unexpected failure allows.
			log({ gate: event.toolName, decision: "allow", pHigh: null, reason: `gate error: ${error instanceof Error ? error.message : String(error)}` });
			return undefined;
		}
	});
}
