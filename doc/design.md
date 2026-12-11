# pi-auto-router — design record

This file records how the router works, why, how it was verified, and the
benchmark behind its default classifier model. The "Full file" block at the end
must match `extensions/auto-router.ts` byte-for-byte; verify with
`python3 scripts/check-doc-sync.py`.

## Routing rules

`route()` runs before every request made with the virtual model and returns a
physical model plus a thinking level.

| Request | Route | Why |
|---|---|---|
| `direct` (compaction summaries, `streamSimple`) | workhorse | needs fidelity, not a router guess; a bad compaction silently loses context |
| `continuation` / `retry` | the model already answering (or that failed); subject to `escalateAfterRequests` below | switching mid-turn discards prompt caches and thinking signatures |
| continuation with ≥ `escalateAfterRequests` replies on workhorse/researcher | the strong model | a turn that keeps going on a small model is struggling; one cache miss beats an endless turn. Auditor turns are exempt (judge models legitimately take long turns); past the switch, sticky keeps the turn on the strong model |
| steering mid-turn | the turn's stored decision | a second classification costs latency and the turn already has context |
| new user message | classifier verdict: complex → strong, judgment-and-not-complex → auditor (when configured), web-research-and-not-complex → researcher, else workhorse | the classifier predicts work type better than the user's last level choice |
| classifier unavailable | thinking-level map (`low`/`medium` → workhorse, `high`/`max`/`xhigh` → strong) | routing must never fail a turn |

Selected level `high`/`max` (and `xhigh` for providers using it) always forces the
strong model — Ctrl+P remains a deliberate escalation, and it suppresses the
judgment and research routes too. Precedence among classifier
verdicts: complex > judgment > research > workhorse. A judgment request that is
also complex goes to the strong model; judgment beats research so audit requests
do not land on the research model. The judgment question is sent only when
`models.auditor` is configured; without it, judgment prompts go to the workhorse.

When a configured model is missing from the catalog (a model can leave a
gateway), `routeTo` walks the configured tiers — workhorse, strong, researcher,
then auditor — and only throws when *all* are gone, which is the single
deliberate throw inside `route()`.

### Turn-length escalation

`escalateAfterRequests` (default 10, `0` disables) counts the model replies since
the last user message — recomputed from `messages` on every request, so it needs
no stored counter, survives restarts and compaction, and cannot drift. When a
workhorse- or researcher-routed turn reaches the count, the router switches the
whole rest of the turn to the strong model. The signal is deliberately blunt:
an agent turn that keeps making requests on the smaller model is looping,
re-editing, or failing repeatedly. The cost is one mid-turn prompt-cache miss;
the alternative is an endless turn on an underpowered model. Auditor turns are
exempt because judgment work legitimately runs long. The count resets
whenever a new user message starts a turn, and the switch is recorded in the
decision log (`source: "state"` with a `turn hit N requests` note) plus the
routed-model display. After the switch the state carries the strong model, so
steering messages keep the turn there; this is pinned by unit test. Verified live with the
threshold lowered to 4: a forced six-request tool turn ran four requests on the
workhorse and flipped to the strong model at request five; unit cases pin the
boundary, the exemption, and stickiness below the threshold
(`bench/test-classifyTurn.mjs`).

## State model

`route()` returns `{model, thinkingLevel, state}`. The state is
`{pComplex, pResearch, pJudgment, model, source}` for the current turn. Pi stores any returned
object as new state before the request is sent, so each branch must return the
existing state (`state ?? request.state` in `routeTo`) unless it deliberately
replaces it. State follows the session branch and survives compaction.

Steering detection (`isSteering`): scanning backwards, skip the newest user
message; if another user message or a tool result appears before any assistant
reply, the previous turn never finished (or a tool loop is underway) — this is
steering. Seven message-shape cases are unit-tested in
`bench/test-isSteering.mjs`, which extracts the function from the deployed file so
the test cannot drift. The first implementation misdetected a fresh message after a
completed turn as steering; the unit tests caught it before release.

## Classifier protocol

The classifier answers TypeSafe-System-One-style questions
(`POST {url}` with `{model, state, instructions, questions}`) in a single forward
pass — no tokens are generated, so answer latency is prompt-prefill-bound. One
call answers the questions (complexity, research, plus judgment when
`models.auditor` is set) with probabilities; the router routes on `P ≥ threshold` (default 0.5, deliberately untuned — the decision log
exists to tune it with real traffic).

Failure semantics, verified on the reference machine:

- connection error, abort, or `timeoutMs` timeout: **no retry**, immediate
  fallback (do not hammer a stuck server; the turn must not hang)
- transient HTTP failure (e.g. a 5xx while the model cold-loads): one retry
  after 2 s, then fallback
- unparseable success body: immediate fallback; well-formed JSON with missing
  probability answers: one bounded retry, then fallback — except a missing
  judgment answer with an auditor tier configured, which after the retry uses
  the two answers it has instead of losing the whole classifier (a server that
  drops the third question degrades only the audit route). This path is
  regression-tested in `bench/test-classifyTurn.mjs`.
- a warm oMLX classifier answers in ~0.5–3 s; a cold wake after idle can take
  ~10–25 s once, absorbed by the default 30 s timeout

`classifyTurn` cannot throw and always terminates; `routeTo` degrades to the
workhorse instead of throwing when a configured model id is missing from the
catalog. Nothing inside `route()` throws on classifier or catalog problems.

## Verification methodology (applied on the reference machine, 2026-12-11)

1. **Unit**: `node bench/test-isSteering.mjs` — 7/7 message shapes green.
2. **Typecheck**: `tsc --strict --noEmit` against the pi types — clean (a
   reviewed-by-four-models pass found a state/thinkingLevel parameter mix-up that
   was a literal type error; the typecheck is part of every change since).
3. **Dispatch integration**: `pi -p --no-session --mode json`, reading the
   dispatched model from the assistant `message_start` event:
   trivial prompt at `:low` → workhorse; race-condition refactor prompt at
   `:low` → strong (only the classifier could route up); web-research prompt at
   `:low` → researcher; trivial prompt at `:high` → strong (escalation overrides
   a `standard` classification).
4. **Sticky path**: a turn containing one successful tool call produced two
   assistant requests on the same backend, state intact.
5. **Fallback**: classifier server stopped — complex prompt at `:low` routed to
   the workhorse via the level map with `source: "fallback"` logged, no
   user-visible error; server restarted — the same prompt routed to strong
   again through the classifier.
6. **Log**: every decision appends one JSONL line (`source`, routed model, both
   probabilities, prompt length — metadata only, never prompt text).

### Reproduce this record

```bash
npm run typecheck                       # tsc --strict clean
node bench/test-isSteering.mjs          # unit tests, 7/7 message shapes
python3 scripts/check-doc-sync.py       # embedded block matches the file
pi -p --no-session --mode json --model '<provider>/auto:low' 'Reply with exactly: ok'
```

The dispatch, sticky-turn, and stopped-server fallback runs read the
`message_start` events and the decision log exactly as described above; they
are reproducible on any machine with the config in place.

### Auditor-tier verification (added after review round 3)

Dispatch-verified on the reference machine: audit-style prompt (evaluate which
incident claims the evidence supports) routed to the auditor model with
pJudgment 0.998; escalated audit prompts route to the strong model. A classifier
200-body missing the judgment answer terminates after one retry and routes on
the two remaining answers — guarded by `bench/test-classifyTurn.mjs`, which
also pins the level-map fallback and the catalog-degrade chain.

## Classifier benchmark (reference run)

`bench/bench-router.py` runs the exact questions the router asks, through the
exact HTTP call, across ten varied prompts covering trivial/standard/complex/
research work and three repetitions per model. Reference results
(Apple M4 Pro, 48 GB, oMLX, 2026-12-11) are committed in
`bench/reference-results-2026-12-11-m4pro.json`:

| Model | mean | median | notes |
|---|---|---|---|
| `OpenJev-1.1-MLX` (27B, 8-bit) | 1891 ms | 1790 ms | |
| `OpenJev-Flash-9B-MLX-4bit` | 831 ms | 527 ms | max 8944 ms = cold load |

- routing decisions (threshold 0.5): **0 disagreements on 10/10 prompts**
- mean \|ΔP(complex)\| 0.069, mean \|ΔP(research)\| 0.057
- both models perfectly stable rep-to-rep

Decision: the 4-bit 9B is the default (`classifier.model`) — identical routing at
~⅓ the median latency and ~⅙ the RAM. The 27B answers are only more confident on borderline
prompts (p 0.93 vs 0.80 against a 0.5 threshold), which does not change decisions.
Re-run the benchmark whenever a new openjev release lands, or if the decision log
shows borderline (0.4–0.6) probabilities piling up.

## Full file

```typescript
/**
 * pi-auto-router - one selectable virtual model, routed per request.
 *
 * Registers `<provider>/auto` as a virtual model for the Pi coding agent.
 * Backend choice per request:
 *
 *   direct (compaction, streamSimple) -> the workhorse model, always
 *   continuations/retries             -> sticky: the model already answering this turn
 *                                        (a workhorse/researcher turn dragging on
 *                                        past escalateAfterRequests replies -> the
 *                                        strong model for the rest of the turn)
 *   steering mid-turn                 -> reuse the turn's stored decision
 *   new user message                  -> a local Jev-style decision model (openjev)
 *                                          rates the work:
 *                                            web research + standard     -> researcher
 *                                            judgment/audit (when models.auditor
 *                                            is set) + not complex        -> auditor
 *                                            `complex` or high/max level -> strong
 *                                            `standard` otherwise        -> workhorse
 *   classifier unavailable            -> falls back to the thinking-level map
 *
 * The classifier speaks the TypeSafe System One protocol (`/v1/systemone`),
 * served by oMLX on macOS or llama.cpp >= 0.6.0 on Linux (see README).
 * Everything machine-specific lives in ~/.pi/agent/auto-router.json — never
 * in this repo. Without a config file the extension registers nothing and Pi
 * runs unchanged.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname } from "node:path";
import * as os from "node:os";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const CONFIG_PATH = os.homedir() + "/.pi/agent/auto-router.json";

/** Expand a leading ~ to the home directory, like a shell would. */
function expandHome(path: string): string {
	return path.startsWith("~") ? os.homedir() + path.slice(1) : path;
}

interface Config {
	/** Provider under which the virtual model is listed, e.g. your gateway provider. */
	provider: string;
	/** Full "provider/model-id" strings for the routing tiers. */
	models: {
		workhorse: string;
		strong: string;
		researcher: string;
		/** Optional judgment/audit tier; omit to route such prompts to the workhorse. */
		auditor?: string;
	};
	classifier: { url: string; model: string; key: string; timeoutMs: number; retries: number };
	/** Route up when P(option) is at least this. */
	threshold: number;
	/** Promote a long-running turn to the strong model after this many model
	 * answers since the last user message. 0 disables. */
	escalateAfterRequests: number;
	logFile: string;
	contextWindow: number;
	maxTokens: number;
}

/** Read ~/.pi/agent/auto-router.json over code defaults. Null when unusable. */
function loadConfig(): Config | null {
	let raw: string;
	try {
		raw = readSync(CONFIG_PATH, "utf8");
	} catch {
		console.warn(`pi-auto-router: no config at ${CONFIG_PATH} — copy config.example.json there. The virtual model is not registered.`);
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} is not valid JSON (${String(error)}) — the virtual model is not registered.`);
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} must contain a JSON object — the virtual model is not registered.`);
		return null;
	}
	const parsedObject = parsed as Record<string, unknown>;
	const provider = typeof parsedObject.provider === "string" ? parsedObject.provider : "";
	const models = (parsedObject.models ?? {}) as Record<string, unknown>;
	const classifier = (parsedObject.classifier ?? {}) as Record<string, unknown>;
	const workhorse = typeof models.workhorse === "string" ? models.workhorse : "";
	const strong = typeof models.strong === "string" ? models.strong : "";
	const researcher = typeof models.researcher === "string" ? models.researcher : workhorse;
	const auditor = typeof models.auditor === "string" ? models.auditor : undefined;
	// findModel splits at the first "/", so a config id without one would make
	// every request throw. Validate the shape here, once, at the trust boundary.
	for (const id of [workhorse, strong, researcher, ...(auditor ? [auditor] : [])]) {
		if (!id.includes("/")) {
			console.warn(`pi-auto-router: model ids in ${CONFIG_PATH} must be "provider/model-id" (got "${id}") — the virtual model is not registered.`);
			return null;
		}
	}
	if (!provider || !workhorse || !strong) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} needs non-empty provider, models.workhorse and models.strong — the virtual model is not registered.`);
		return null;
	}
	const numberOr = (value: unknown, fallback: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	return {
		provider,
		models: { workhorse, strong, researcher, ...(auditor ? { auditor } : {}) },
		classifier: {
			url: typeof classifier.url === "string" ? classifier.url : "http://127.0.0.1:8000/v1/systemone",
			model: typeof classifier.model === "string" ? classifier.model : "OpenJev-Flash-9B-MLX-4bit",
			key: typeof classifier.key === "string" ? classifier.key : "",
			timeoutMs: Math.max(1_000, numberOr(classifier.timeoutMs, 30_000, 1_000, 600_000)),
			retries: numberOr(classifier.retries, 1, 0, 5),
		},
		threshold: numberOr(parsedObject.threshold, 0.5, 0, 1),
		escalateAfterRequests: numberOr(parsedObject.escalateAfterRequests, 10, 0, 100),
		logFile: typeof parsedObject.logFile === "string" ? expandHome(parsedObject.logFile) : os.homedir() + "/.pi/agent/auto-router.jsonl",
		contextWindow: Math.max(1, numberOr(parsedObject.contextWindow, 1_000_000, 1, 100_000_000)),
		maxTokens: Math.max(1, numberOr(parsedObject.maxTokens, 65_536, 1, 10_000_000)),
	};
}

const CONFIG = loadConfig();

/** Router state: the current turn's classification and the backend it chose. */
interface RouterState {
	pComplex: number | null;
	pResearch: number | null;
	pJudgment: number | null;
	model: string;
	source: "classifier" | "state" | "fallback";
}

/** Classifier answers for a new user message. pJudgment is present only when
 * an auditor tier is configured. */
interface Verdict {
	pComplex: number;
	pResearch: number;
	pJudgment?: number;
}
type RouterRequest = ModelRouteRequest<RouterState>;

function lastUserText(messages: readonly Message[]): string {
	const content = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Steering when another user message is more recent than the last assistant reply. */
function isSteering(messages: readonly Message[]): boolean {
	let skippedLatest = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = messages[i].role;
		if (role === "user") {
			if (!skippedLatest) {
				skippedLatest = true;
				continue;
			}
			return true; // a second, older user message: the turn never finished
		}
		if (role === "toolResult") return true; // a tool loop was underway: steering, not a fresh turn
		if (role === "assistant") return false;
	}
	return false;
}

/** Model answers since the last user message — one per request this turn. A
 * long-running turn on a small model is the struggle signal for escalation. */
function answersThisTurn(messages: readonly Message[]): number {
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			lastUser = i;
			break;
		}
	}
	let count = 0;
	for (let i = lastUser + 1; i < messages.length; i++) {
		if (messages[i].role === "assistant") count++;
	}
	return count;
}

/** Append one decision line. Fire-and-forget: logging must never fail a turn. */
function log(entry: Record<string, unknown>): void {
	const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
	mkdir(dirname(CONFIG!.logFile), { recursive: true })
		.then(() => appendFile(CONFIG!.logFile, line))
		.catch(() => {});
}

async function classifyOnce(prompt: string, signal: AbortSignal | undefined): Promise<Response> {
	const cfg = CONFIG!.classifier;
	const timeout = AbortSignal.timeout(cfg.timeoutMs);
	return fetch(cfg.url, {
		method: "POST",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: {
			"Content-Type": "application/json",
			...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
		},
		body: JSON.stringify({
			model: cfg.model,
			state: { prompt },
			instructions: "You judge software engineering work requests.",
			questions: {
				complexity: {
					type: "choice",
					instructions: "How demanding is the software engineering work requested in `prompt`?",
					criteria: {
						standard: "Ordinary features, fixes, reviews, or questions",
						complex: "Subtle design, cross-cutting changes, or hard debugging",
					},
				},
				research: {
					type: "choice",
					instructions: "Does the work in `prompt` need web research?",
					criteria: {
						self_contained: "All needed information is in the prompt, the session, or the codebase",
						web_research: "The work needs searching the web, external docs, or references outside the session",
					},
				},
				...(CONFIG!.models.auditor
					? {
						judgment: {
							type: "choice",
							instructions: "Does the work in `prompt` ask for evaluation, verification, or judgment of existing content, answers, or claims?",
							criteria: {
								do_work: "The prompt asks to build, fix, explain, or research something",
								judgment: "The prompt asks to evaluate, verify, audit, or judge existing work, answers, or claims",
							},
						},
					}
					: {}),
			},
		}),
	});
}

/** Classify the new user message. Null when unavailable. */
async function classifyTurn(request: RouterRequest): Promise<Verdict | null> {
	const prompt = lastUserText(request.messages).slice(0, 16_000);
	if (!prompt) return null;
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await classifyOnce(prompt, request.signal);
			// Retry only transient failures; a 400/401/404 will not heal in 2 s.
			if (!response.ok && response.status !== 429 && response.status < 500) return null;
			if (response.ok) {
				const body = (await response.json()) as {
					answers?: {
						complexity?: { probabilities?: { complex?: number } };
						research?: { probabilities?: { web_research?: number } };
						judgment?: { probabilities?: { judgment?: number } };
					};
				};
				const pComplex = body.answers?.complexity?.probabilities?.complex;
				const pResearch = body.answers?.research?.probabilities?.web_research;
				const pJudgment = body.answers?.judgment?.probabilities?.judgment;
				// A judgment answer is required only when an auditor tier exists. A
				// 200 that omits it gets one bounded retry (malformed body); if the
				// server consistently drops the question, use the two answers we
				// have rather than losing the whole classifier (review round 3 —
				// a bare `continue` here used to bypass the retry bound and hang).
				if (pComplex !== undefined && pResearch !== undefined) {
					if (pJudgment !== undefined || !CONFIG!.models.auditor) {
						return { pComplex, pResearch, ...(pJudgment !== undefined ? { pJudgment } : {}) };
					}
					if (attempt >= CONFIG!.classifier.retries) {
						console.warn("pi-auto-router: classifier dropped the judgment answer; routing without judgment.");
						return { pComplex, pResearch };
					}
				}
			}
		} catch {
			return null; // abort or timeout: do not hammer a stuck server
		}
		if (attempt >= CONFIG!.classifier.retries) return null;
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
}

function findModel(fullId: string): { provider: string; id: string } {
	const slash = fullId.indexOf("/");
	if (slash < 0) throw new Error(`pi-auto-router: model "${fullId}" must be "provider/model-id"`);
	return { provider: fullId.slice(0, slash), id: fullId.slice(slash + 1) };
}

function routeTo(
	request: RouterRequest,
	ctx: ExtensionContext,
	fullId: string,
	state?: RouterState,
	thinkingLevel: RouterRequest["thinkingLevel"] = request.thinkingLevel,
): ModelRoute<RouterState> {
	const target = findModel(fullId);
	let model = ctx.modelRegistry.find(target.provider, target.id);
	if (!model) {
		// A missing catalog entry must not fail the turn (models can leave a
		// gateway). Try every configured tier in order before giving up.
		const chain = [
			CONFIG!.models.workhorse,
			CONFIG!.models.strong,
			CONFIG!.models.researcher,
			...(CONFIG!.models.auditor ? [CONFIG!.models.auditor] : []),
		];
		const seen = new Set([fullId]);
		for (const candidate of chain) {
			if (seen.has(candidate)) continue;
			seen.add(candidate);
			const c = findModel(candidate);
			model = ctx.modelRegistry.find(c.provider, c.id);
			if (model) break;
		}
		if (!model) {
			// No configured model is in the catalog: there is no honest route left.
			// This is the single deliberate throw inside route() (see doc/design.md).
			throw new Error(`pi-auto-router: "${fullId}" and every configured fallback are gone from the catalog`);
		}
		const routed = model.provider + "/" + model.id;
		log({ reason: request.reason, source: "fallback", routed, note: `model ${fullId} not in catalog` });
		console.warn(`pi-auto-router: model ${fullId} not in catalog; routing to ${routed}.`);
	}
	// Return the state unchanged so it survives continuations; Pi stores returned objects only.
	return { model, thinkingLevel, state: state ?? request.state };
}

export default function (pi: ExtensionAPI) {
	if (!CONFIG) return; // unusable config is reported by loadConfig; register nothing
	const BY_LEVEL: Record<string, string> = {
		low: CONFIG.models.workhorse,
		medium: CONFIG.models.workhorse,
		high: CONFIG.models.strong,
		max: CONFIG.models.strong,
		xhigh: CONFIG.models.strong,
	};
	pi.registerVirtualModel<RouterState>({
		provider: CONFIG.provider,
		id: "auto",
		name: "Auto",
		thinkingLevels: ["low", "medium", "high", "max"],
		contextWindow: CONFIG.contextWindow,
		maxTokens: CONFIG.maxTokens,
		route: async function (request, ctx) {
			if (request.reason === "direct") return routeTo(request, ctx, CONFIG.models.workhorse);
			const sticky = request.failed ?? request.previous;
			if (request.reason !== "user" && sticky) {
				// Turn-length escalation: a workhorse/researcher turn that keeps
				// going is struggling (loops, repeated re-edits, failing retries).
				// The strong model finishes it — one mid-turn cache miss beats an
				// endless turn. Judge models (auditor) are exempt: long turns are
				// normal for them. Past the switch, sticky keeps the turn on strong.
				const stickyFull = sticky.model.provider + "/" + sticky.model.id;
				const canEscalate = stickyFull !== CONFIG.models.strong && stickyFull !== CONFIG.models.auditor;
				if (
					CONFIG.escalateAfterRequests > 0 &&
					canEscalate &&
					answersThisTurn(request.messages) >= CONFIG.escalateAfterRequests
				) {
					log({
						reason: request.reason,
						source: "state",
						routed: CONFIG.models.strong,
						note: `turn hit ${answersThisTurn(request.messages)} requests on ${stickyFull}; escalating (escalateAfterRequests=${CONFIG.escalateAfterRequests})`,
					});
					// Carry the switch into state: a steering message after the flip
					// reuses state.model and must stay on the strong model.
					const escalatedState = request.state ? { ...request.state, model: CONFIG.models.strong } : request.state;
					return routeTo(request, ctx, CONFIG.models.strong, escalatedState, sticky.thinkingLevel ?? request.thinkingLevel);
				}
				return routeTo(request, ctx, stickyFull, request.state, sticky.thinkingLevel ?? request.thinkingLevel);
			}
			// Steering mid-turn: reuse the turn's stored decision instead of paying
			// another classification. Falls through when no state exists yet.
			if (isSteering(request.messages) && request.state?.model) {
				log({ reason: request.reason, source: "state", routed: request.state.model, pComplex: request.state.pComplex, pResearch: request.state.pResearch, pJudgment: request.state.pJudgment });
				return routeTo(request, ctx, request.state.model);
			}
			// New user message: the decision model judges the work. A selected
			// high/max/xhigh level counts as a deliberate escalation and overrides `standard`.
			const escalated = ["high", "max", "xhigh"].includes(request.thinkingLevel);
			const verdict = await classifyTurn(request);
			let model: string;
			let source: RouterState["source"];
			if (verdict === null) {
				model = BY_LEVEL[request.thinkingLevel] ?? CONFIG.models.workhorse;
				source = "fallback";
			} else {
				const complex = verdict.pComplex >= CONFIG.threshold || escalated;
				// Precedence: complex > judgment > research > workhorse. Judgment and
				// research both lose to complex; judgment beats research so an audit
				// request does not land on the research model.
				const judgment =
					verdict.pJudgment !== undefined && verdict.pJudgment >= CONFIG.threshold && !complex && !!CONFIG.models.auditor;
				const research = verdict.pResearch >= CONFIG.threshold && !complex && !judgment;
				model = judgment
					? CONFIG.models.auditor ?? CONFIG.models.workhorse
					: research
						? CONFIG.models.researcher
						: complex
							? CONFIG.models.strong
							: CONFIG.models.workhorse;
				source = "classifier";
			}
			const state: RouterState = {
				pComplex: verdict?.pComplex ?? null,
				pResearch: verdict?.pResearch ?? null,
				pJudgment: verdict?.pJudgment ?? null,
				model,
				source,
			};
			log({
				reason: request.reason,
				source,
				routed: model,
				escalated,
				pComplex: state.pComplex,
				pResearch: state.pResearch,
				pJudgment: state.pJudgment,
				promptChars: lastUserText(request.messages).length,
			});
			return routeTo(request, ctx, model, state);
		},
	});
}
```
