# Local Classifier Suite (Items 1–5) Implementation Plan

> **For agentic workers:** Follow TDD strictly (write failing test first, run it to see RED, implement minimal code to reach GREEN, verify all checks, commit). Keep changes lean (Ponytail: no dead abstractions, no extra dependencies, Node stdlib + Pi types only).

**Goal:** Register any configured Jev-like / System One endpoint (`oMLX`, `llama.cpp`, or remote `/v1/systemone` gateway) as a first-class Pi `classifier` provider and implement all five capabilities from `doc/classifier-review.md`:
1. Backend-agnostic Pi `classifier` provider extension (`extensions/classifier-provider.ts`)
2. Symptom-based mid-turn loop escalation (`loopGate` in `extensions/auto-router.ts`)
3. `:high`/`:xhigh` classifier short-circuit + sticky session routing with topic-pivot re-entry (`stickySession` in `extensions/auto-router.ts`)
4. Zero-context `codemode` batch triage helpers for Prow logs, PR review comments, and search passages (`scripts/codemode-triage.mjs`)
5. `pi-subagents` review-loop convergence gate + JS `models.classify()` pairwise best-of-N judge (`scripts/review-gate.mjs`)

**Architecture:**
- Keep `~/.pi/agent/auto-router.json` as the single machine config source (`CONFIG_PATH` overrideable via `process.env.HOME` in tests, matching existing `bench/test-*.mjs` convention).
- Preserve 100% backward compatibility in `extensions/auto-router.ts` when new optional blocks (`loopGate`, `stickySession`) are absent from config so all existing assertions in `bench/test-classifyTurn.mjs` and `bench/test-isSteering.mjs` pass unchanged, while enabling the tuned defaults in `config.example.json`.
- Use only `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and Node built-ins (`node:fs`, `node:os`, `node:path`). Add every new `.ts` extension file to `scripts/check-types.mjs` and keep the embedded code block in `doc/design.md` byte-identical to `extensions/auto-router.ts` (`npm run check:doc`).

---

## Task 1: Backend-Agnostic Jev / System One Classifier Provider (`extensions/classifier-provider.ts`)

**Files:**
- Create: `bench/test-classifierProvider.mjs`
- Create: `extensions/classifier-provider.ts`
- Modify: `scripts/check-types.mjs`

### Contract & Requirements

1. Read `~/.pi/agent/auto-router.json` at load time (same `os.homedir() + "/.pi/agent/auto-router.json"` pattern as `auto-router.ts` and `risk-gate.ts`). If missing, malformed, or `classifier.enabled === false`, return without registering anything. Do NOT name anything after `oMLX` — this registers any Jev-like `/v1/systemone` classifier (`oMLX`, `llama.cpp`, vLLM, or remote System One gateway).
2. Default classifier fields:
   - `providerId`: `config.classifier?.provider ?? "jev"` (must be non-empty string)
   - `url`: `config.classifier?.url ?? "http://127.0.0.1:8000/v1/systemone"`
   - `model`: `config.classifier?.model ?? "OpenJev-Flash-9B-MLX-4bit"`
   - `key`: `config.classifier?.key ?? ""`
   - `timeoutMs`: positive number, default `30_000`
   - `retries`: integer `>= 0`, default `1`
   - `contextWindow`: positive number, default `32_768`
3. Register via `pi.registerProvider(providerId, { ... })`:
   - `apiKey`: `key || "local"` (Pi requires configured auth for `getAvailableOfType("classifier")` to list the model!)
   - `models`: one `ProviderClassifierModelConfig`:
     ```ts
     {
       type: "classifier",
       id: modelId,
       name: modelId,
       api: "typesafe-system-one",
       baseUrl: url,
       input: ["text"],
       cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
       contextWindow,
     }
     ```
   - `classifiers`: `{ "typesafe-system-one": { classify } }` implementing `ProviderClassifier` from `@earendil-works/pi-ai`.
4. `classify(model, context, options)` behavior:
   - Never throws; always resolves to `ClassifierResult`:
     `{ api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "stop" | "error" | "aborted", errorMessage?, usage?, timestamp: Date.now() }`.
   - Reject `context.images?.length` when `!model.input.includes("image")` by returning `stopReason: "error"`.
   - Wire translation for any `/v1/systemone` endpoint:
     - `choice` -> `{ type: "choice", instructions, criteria }` -> expects `answer.probabilities` record of finite numbers; pick `choice` as `answer.choice` if string else argmax key of `probabilities`; compute `confidence` if finite number from server else `(n * peak - 1) / Math.max(1, n - 1)`.
     - `bool` -> translate to `{ type: "choice", instructions: question.instructions, criteria: { yes: question.criteria.true, no: question.criteria.false } }`. **Why:** Every `/v1/systemone` implementation (`oMLX`, `llama.cpp`, OpenJev, TypeSafe) scores binary `{ yes, no }` `choice` questions, whereas not all local System One servers implement TypeSafe's `noul` wire type. Map `probabilities.yes` back to `{ type: "bool", probability }` (and if a server returns `{ type: "noul", noul: number }`, accept that too).
     - `score` -> if server supports `type: "score"` with numeric `score`, accept `{ type: "score", score }` when returned; on wire send indexed `choice` keys `"0".."k-1"` (`Object.fromEntries(question.criteria.map((c, i) => [String(i), c]))`), computing expected value `sum(i * p_i)` as `score` and `(n * peak - 1) / Math.max(1, n - 1)` as `confidence` (while also accepting a native `{ type: "score", score, confidence }` response if a server returns one).
   - Timeout & retry semantics matching `auto-router.ts`:
     - Combine `AbortSignal.timeout(timeoutMs)` with `options?.signal` (`AbortSignal.any` when `options?.signal` is provided).
     - Connection error / timeout / abort: **no retry**, return `stopReason: options?.signal?.aborted ? "aborted" : "error"` with `errorMessage`.
     - Transient non-2xx HTTP status: up to `retries` retries after 2,000 ms (unless `options?.signal` aborts), then `stopReason: "error"`.
     - Malformed JSON or non-numeric probabilities: return `stopReason: "error"` with descriptive `errorMessage`.
5. Add `extensions/classifier-provider.ts` to `files` in `scripts/check-types.mjs`.
6. Unit test `bench/test-classifierProvider.mjs`:
   - Missing config registers nothing; `classifier.enabled: false` registers nothing.
   - Valid config calls `pi.registerProvider("jev", ...)` (and honors custom `classifier.provider`) with `type: "classifier"` and non-empty `apiKey`.
   - `classify()` handles `choice`, `bool` (translated to `yes`/`no` choice and mapped back to `{ type: "bool", probability }`, plus native `noul` acceptance), and `score` (mapped back to expected numeric `score` in `[0, criteria.length - 1]`).
   - Transient 503 retries once and succeeds; network error does not retry and returns `stopReason: "error"`; caller `AbortSignal` returns `stopReason: "aborted"`; string/NaN probability returns `stopReason: "error"`.

---

## Task 2 & Task 3: `extensions/auto-router.ts` Upgrades (`:high` Short-Circuit, `loopGate`, `stickySession` Topic-Pivot, Registry Classifier Lookup)

**Files:**
- Modify: `bench/test-classifyTurn.mjs`
- Modify: `extensions/auto-router.ts`
- Modify: `doc/design.md` (sync embedded TypeScript block + document new blocks)
- Modify: `config.example.json`

### Contract & Requirements

1. **`:high` / `xhigh` / `max` Classifier Short-Circuit (Task 3a):**
   - Today, `request.thinkingLevel` in `["high", "max", "xhigh"]` sets `escalated = true`, then still awaits `classifyTurn(request)` even though `complex = pComplex >= threshold || escalated` forces `CONFIG.models.strong` and suppresses `judgment`, `research`, and `workhorse`!
   - Change: When `escalated` is `true` AND `!CONFIG.tags` (tags are not enabled):
     - Do **not** call `classifyTurn(request)`!
     - Route directly to `CONFIG.models.strong` with `state = { pComplex: null, pResearch: null, pJudgment: null, model: CONFIG.models.strong, source: "state" }` and log `{ reason: request.reason, source: "state", routed: CONFIG.models.strong, escalated: true, promptChars: lastUserText(request.messages).length, note: "manual high escalation" }`.
     - Note: `frontier` + `thinkingLevel === "max"` check still runs *before* this, unchanged. And when `CONFIG.tags` *is* enabled, keep calling `classifyTurn` so configured guardrail tags are still logged.
     - Verify existing assertion `escalated judgment routes to the strong model` in `bench/test-classifyTurn.mjs` still passes AND add an assertion verifying `current.calls === 0` when `:high` is selected without `tags`!

2. **Registry-First Classifier Dispatch in `auto-router.ts`:**
   - Pass `ctx` into `classifyTurn(request, ctx)` (and `classifyLoop` helper).
   - If `ctx.modelRegistry.findOfType?.("classifier", CONFIG.classifier.provider, CONFIG.classifier.model)` (where `CONFIG.classifier.provider` defaults to `"jev"`) returns a registered classifier model AND `typeof ctx.modelRegistry.classify === "function"`, use `ctx.modelRegistry.classify(...)`! Otherwise fall back to the existing `fetch(CONFIG.classifier.url, ...)` path so standalone unit tests with minimal mock `{ modelRegistry: { find } }` continue working unchanged!

3. **Symptom-Based Mid-Turn Loop Escalation (`loopGate`, Task 2):**
   - Config shape (optional block in `~/.pi/agent/auto-router.json`; absent or `enabled: false` preserves exact current behavior):
     ```ts
     loopGate?: {
       enabled: boolean;
       /** Minimum model answers in this turn before checking for looping (default 12). */
       afterRequests: number;
       /** Minimum toolResult messages with isError===true in this turn to trigger an early loop check (default 2). */
       afterErrors: number;
       /** Escalate to strong when P(looping) >= threshold (default 0.7). */
       threshold: number;
       /** Minimum additional answers before re-checking after a "progressing" verdict (default 6). */
       cooldownRequests: number;
     }
     ```
   - Helper `toolErrorsThisTurn(messages)`: counts `role === "toolResult"` messages with `(m as { isError?: boolean }).isError === true` after the last `user` message.
   - Helper `recentTurnTrace(messages)`: extracts up to the last 6 messages after the last `user` message (`assistant` text/toolCall names + `toolResult` toolName/`isError`/first 200 chars), capped at `2_000` chars total.
   - In `route()` continuation/retry branch (`request.reason !== "user" && sticky`):
     - First run existing deterministic `escalationTarget(...)` (`frontier.afterRequests` and hard `escalateAfterRequests` ceiling).
     - If no deterministic rung fired, `CONFIG.loopGate?.enabled` is true, `stickyFull !== CONFIG.models.strong`, `stickyFull !== CONFIG.frontier?.model`, `stickyFull !== CONFIG.models.auditor`, and `(answers >= loopGate.afterRequests || errors >= loopGate.afterErrors)`:
       - Check cooldown: skip if `request.state?.lastLoopCheckAt !== undefined && answers - request.state.lastLoopCheckAt < loopGate.cooldownRequests`.
       - Call `classifyLoop(trace, request.signal, ctx)` with single `AbortSignal.timeout(Math.min(CONFIG.classifier.timeoutMs, 5_000))` (no retry—never stall a continuation loop if classifier is down):
         - Question `progress`: `choice` between `progressing` ("Reading new files, making forward progress, or fixing distinct issues") and `looping` ("Repeating failed commands or edits, oscillating, or stuck on the same error").
       - Always record `lastLoopCheckAt: answers` in returned `RouterState`.
       - If `pLooping !== null && pLooping >= loopGate.threshold`: escalate to `CONFIG.models.strong`, update `state.model = CONFIG.models.strong`, log `note: "loopGate escalated (pLooping=...)"`, and route to `CONFIG.models.strong`!
       - If classifier fails or `pLooping < loopGate.threshold`: keep `stickyFull` (fail-open to normal sticky behavior).

4. **Session Stickiness + Topic-Pivot Check (`stickySession`, Task 3b):**
   - Config shape (optional block; absent or `enabled: false` preserves exact current behavior):
     ```ts
     stickySession?: {
       enabled: boolean;
       /** Re-route on a new user turn only when P(new_topic) >= pivotThreshold (default 0.6). */
       pivotThreshold: number;
     }
     ```
   - Helper `previousUserText(messages)`: text of the second-most-recent `user` message (before the current fresh `user` message), truncated to `4_000` chars.
   - On a fresh user message at non-escalated thinking level (`low`/`medium`) when `CONFIG.stickySession?.enabled` is true, `request.state?.model` is already set, and `previousUserText(request.messages)` is non-empty:
     - Include an extra question `pivot` in `classifyOnce`'s single System One pass (zero extra HTTP calls!):
       - `state`: `{ previous_prompt: prevText, prompt: currentText }`
       - `pivot`: `choice` with `same_task` ("Follow-up, refinement, next step, or question on the current task") vs `new_topic` ("Unrelated task, major architectural pivot, or brand-new problem").
     - If `verdict` succeeds and `verdict.pPivot !== undefined && verdict.pPivot < CONFIG.stickySession.pivotThreshold`:
       - Keep `request.state.model` (preserving prompt cache across follow-up turns!) unless `struggleRepeats` promotes it to `strong` or the new verdict explicitly demands `strong` (`verdict.pComplex >= CONFIG.threshold`) while `request.state.model` was `workhorse`!
       - Log `note: "stickySession kept model (pPivot=...)"`.

5. Update `config.example.json` to document `classifier.provider` (`"jev"`), `escalateAfterRequests: 25`, `loopGate` (`enabled: true, afterRequests: 12, afterErrors: 2, threshold: 0.7, cooldownRequests: 6`), and `stickySession` (`enabled: true, pivotThreshold: 0.6`), while setting `tags.enabled: false` by default with clear comment.
6. Sync `doc/design.md`'s `# Full file` typescript block with `extensions/auto-router.ts` and verify `npm run check:doc` passes!

---

## Task 4: Noise-Gate `codemode` Batch Triage (`scripts/codemode-triage.mjs`)

**Files:**
- Create: `bench/test-codemodeTriage.mjs`
- Create: `scripts/codemode-triage.mjs`

### Contract & Requirements

Build a zero-dependency ES module (`scripts/codemode-triage.mjs`) that works both:
- **Imported or pasted in Pi `codemode` scripts** via any `classifyFn(context)` (wrapping `(ctx) => models.classify(classifierModel, ctx)`), AND
- **As a CLI tool** (`node scripts/codemode-triage.mjs --mode prow|reviews|passages --input <file.json> [--url ...] [--model ...]`) talking to `~/.pi/agent/auto-router.json`'s `classifier` endpoint when no `classifyFn` is injected.

Export three pure async batch functions (with bounded concurrency, default `concurrency = 4`):

1. `triageProwLogs(items, classifyFn, options = { threshold: 0.5, concurrency: 4 })`
   - `items`: `Array<{ id: string; job?: string; logTail: string }>` (truncates `logTail` to last `6_000` chars).
   - Classifies each item on:
     - `category`: `choice` (`code_regression`, `infra_or_quota`, `known_flake_or_timeout`)
     - `actionable`: `bool` (`true`: "Likely caused by code/config changes and actionable by a developer", `false`: "Transient CI, cloud quota, network outage, or unrelated flake")
   - Returns `{ actionable: [...], filteredOut: number, errors: number }` sorted by `pActionable` descending, keeping items with `pActionable >= threshold` or `category === "code_regression"`.

2. `triageReviewComments(comments, classifyFn, options = { threshold: 0.5, concurrency: 4 })`
   - `comments`: `Array<{ id: string; author?: string; path?: string; body: string }>` (truncates `body` to `4_000` chars).
   - Classifies each comment on:
     - `kind`: `choice` (`blocking_bug`, `actionable_improvement`, `nit_or_praise_or_bot`)
     - `severity`: `score` (`["non_actionable", "minor_nit", "should_fix", "must_fix_blocker"]`)
   - Filters out `nit_or_praise_or_bot` below `threshold` (`score < 1.5` and `probabilities.blocking_bug + probabilities.actionable_improvement < threshold`), returning ranked actionable comments (`score` descending) + summary counts.

3. `filterPassages(claim, passages, classifyFn, options = { threshold: 0.5, concurrency: 4 })`
   - `passages`: `Array<{ url?: string; title?: string; text: string }>` (truncates `text` to `4_000` chars).
   - Classifies `{ claim, passage }` on `relevant`: `bool` (`true`: "Directly answers, supports, or refutes the claim with concrete facts", `false`: "Tangential, boilerplate, or unrelated").
   - Returns passages with `probability >= threshold` sorted by `probability` descending, plus `droppedCount`.

4. `createHttpClassifier({ url, model, key, timeoutMs })`: lightweight adapter implementing the exact same `(context) => Promise<ClassifierResult>` shape over any `/v1/systemone` Jev-like endpoint so CLI usage and `codemode` `models.classify` share 100% of the logic.
5. `bench/test-codemodeTriage.mjs`: tests all three triage functions, concurrency preservation, truncation bounds, sorting, error/malformed-response resilience (failed items reported in `errors`, never crashing the batch), and `createHttpClassifier` wire mapping.

---

## Task 5: `pi-subagents` Review-Loop Gate & JS Pairwise Judge (`scripts/review-gate.mjs`)

**Files:**
- Create: `bench/test-reviewGate.mjs`
- Create: `scripts/review-gate.mjs`
- Modify: `package.json` (wire all new `bench/test-*.mjs` suites into `npm test`)
- Modify: `README.md` (concise documentation for `classifier-provider.ts`, `loopGate`/`stickySession`, `codemode-triage.mjs`, and `review-gate.mjs`)

### Contract & Requirements

1. `evaluateReview({ diffSummary, reviewOutput }, classifyFn, options = { blockThreshold: 0.6, nitThreshold: 0.5 })`:
   - Truncates `diffSummary` (`4_000` chars) and `reviewOutput` (`8_000` chars).
   - Calls `classifyFn` with:
     - `verdict`: `choice`:
       - `ship`: "Approved, clean, or no defects found"
       - `minor_nits_only`: "Style suggestions, optional cleanups, or non-blocking notes only"
       - `blocking_defect`: "Concrete bug, regression, security flaw, missing test, or broken requirement"
   - Computes `pBlocking = probabilities.blocking_defect`, `pShip = probabilities.ship`, `pNits = probabilities.minor_nits_only`.
   - Returns `{ action: "rerun_worker" | "done", verdict, pBlocking, pNits, pShip }`:
     - `"rerun_worker"` iff `stopReason === "stop"` and `pBlocking >= blockThreshold`.
     - On classifier error (`stopReason !== "stop"`), returns `{ action: "error", errorMessage }` so callers decide explicitly.

2. `judgeCandidates({ task, candidates }, classifyFn, options = { sureThreshold: 0.6 })`:
   - Native JS / `codemode`-ready port of `scripts/judge.py` WITH **position-debiasing** (`(A, B)` AND `(B, A)` forward passes per adjacent pair!):
     - In pass 1 (`a = cand[i], b = cand[i+1]`) and pass 2 (`a = cand[i+1], b = cand[i]`), average `P(first) = (p1.a + p2.b) / 2`, `P(second) = (p1.b + p2.a) / 2`, `P(tie) = (p1.tie + p2.tie) / 2`, and `pSure = (p1.sure + p2.sure) / 2`.
     - A candidate wins the pair only when `pSure >= sureThreshold` and its debiased win probability beats both the opponent and `tie` (so position bias cancels out!).
   - Returns `{ winnerIndex: number | null, winnerName: string | null, pairs: [...] }`.

3. CLI interface in `scripts/review-gate.mjs`:
   - `node scripts/review-gate.mjs review --review <file|-> [--diff <file>] [--threshold 0.6]` -> prints JSON `{ action, verdict, pBlocking, ... }` (exit 0).
   - `node scripts/review-gate.mjs judge --task "..." --candidate a.txt --candidate b.txt [...]` -> prints JSON `{ winnerIndex, winnerName, pairs }`.

4. Wire `package.json` `"test"` script to run every `bench/test-*.mjs` suite plus `python3 scripts/frontier-spend.py --self-check` and `python3 scripts/session-audit.py --self-check`:
   - `bench/test-isSteering.mjs`
   - `bench/test-classifyTurn.mjs`
   - `bench/test-predictedLongModel.mjs`
   - `bench/test-decide.mjs`
   - `bench/test-riskGate.mjs`
   - `bench/test-classifierProvider.mjs`
   - `bench/test-codemodeTriage.mjs`
   - `bench/test-reviewGate.mjs`

5. Update `README.md` concisely so all 5 capabilities and commands are documented cleanly (framing the classifier provider generically for any Jev-like `/v1/systemone` server, whether `oMLX`, `llama.cpp`, or remote) without breaking `scripts/check-doc-sync.py`.
