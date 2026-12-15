# Evaluable Telemetry, Session Join & Identical-Error Loop Breaker Plan

> **For agentic workers:** Follow TDD strictly (RED test first → minimal GREEN implementation → `npm test && npm run typecheck && npm run check:doc`). Use only Node/Python stdlib and Pi types—zero new npm dependencies.

**Goal:** Make `~/.pi/agent/auto-router.jsonl` fully evaluable for threshold calibration and cache-hit analysis, incorporating the **only two ideas** from `../pi-otel/` and `../pi-learner/` that earn their keep:
1. From `../pi-otel/`: **`sessionId` correlation** (`ctx.sessionManager?.getSessionId?.()`) so routing/classifier JSONL events join directly to Pi's native `~/.pi/agent/sessions/*/*.jsonl` token/cache/bail-out records—without adding 7 `@opentelemetry/*` packages or `.pi/traces.jsonl` repo clutter.
2. From `../pi-learner/`: **stateless identical-failed-tool-call loop detection** (fixing `pi-learner` `CircuitBreaker`'s parallel-call scalar bug by joining `toolCall.id` → `toolResult.toolCallId` over `request.messages`) so a model failing on the exact same `(toolName, arguments)` twice in one turn escalates to `strong` in **0 ms** without waiting 12 answers.

**Explicitly Rejected (Ponytail / YAGNI):**
- **`../pi-otel/` SDK & `.pi/traces.jsonl`:** Duplicates token/cache usage Pi already writes to `~/.pi/agent/sessions/`, adds 7 npm packages, and writes `.pi/` inside user repos.
- **`../pi-learner/` `AGENTS.md` auto-writer, `sanitizer.ts`, and `.pi/playbooks.json`:** Writes state inside user repos and promotes raw command strings into `AGENTS.md` after 3 hits (`src/miner/classifier.ts` is string templates, not a classifier), polluting prompt caches.

---

## Task 1: Structured Evaluable Logging + `sessionId` Correlation

**Files:**
- Modify: `bench/test-classifyTurn.mjs`
- Modify: `bench/test-classifierProvider.mjs`
- Modify: `extensions/auto-router.ts`
- Modify: `extensions/classifier-provider.ts`

### Requirements

1. **`sessionId` helper in `extensions/auto-router.ts`:**
   - Extract `sessionId(ctx): string | undefined` via `ctx?.sessionManager?.getSessionId?.()` (non-empty string only; omitted when absent so existing mock `ctx` objects in tests work unchanged). Include `...(sid ? { sessionId: sid } : {})` on every `log(...)` entry in `route()`.
2. **Classifier `latencyMs` & full `pPivot` / `kept` fields on fresh turns (`extensions/auto-router.ts`):**
   - Measure `latencyMs = Math.round(performance.now() - t0)` inside `classifyTurn` and return `latencyMs` on the verdict.
   - On fresh-turn log lines (`source: "classifier"` or `"fallback"`), emit numeric `pPivot: verdict?.pPivot ?? null` whenever `stickySession` asked the `pivot` question, boolean `stickyKept` (`true` when `stickySession` kept the prior model, `false` when evaluated and pivoted/overridden), and `latencyMs` when `verdict` was attempted.
3. **Log every `loopGate` check — including negative (`keep`) and failed (`error`) checks (`extensions/auto-router.ts`):**
   - Measure `latencyMs` inside `classifyLoop`.
   - Whenever `classifyLoop` runs, emit a dedicated calibration event line:
     ```ts
     log({
       sessionId: sid,
       event: "loop_check",
       stickyModel: stickyFull,
       decision: pLooping === null ? "error" : pLooping >= loopGate.threshold ? "escalate" : "keep",
       pLooping,
       answers,
       toolErrors: errors,
       latencyMs,
     });
     ```
   - Note: `event: "loop_check"` has **no `routed` field**, so `frontierRequestsThisMonth()` and `scripts/frontier-spend.py` ignore it automatically!
   - On any continuation escalation line (`routed: target`), also emit numeric `answers` and `toolErrors` fields alongside `note`.
4. **Telemetry in `extensions/classifier-provider.ts`:**
   - Read `logFile` from `~/.pi/agent/auto-router.json` (default `"~/.pi/agent/auto-router.jsonl"`, same `expandHome` + fire-and-forget `appendFile` pattern; `classifier.logCalls !== false` default `true`).
   - At the end of `classify(model, context, options)`, fire-and-forget append one metadata-only JSONL line (never prompt/state text):
     ```ts
     {
       ts: new Date().toISOString(),
       ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
       event: "classify",
       provider: model.provider,
       model: model.id,
       questionCount: Object.keys(context.questions).length,
       stopReason: result.stopReason,
       latencyMs,
     }
     ```

---

## Task 2: Stateless Identical-Failed-Tool-Call Escalation (from `pi-learner`)

**Files:**
- Modify: `bench/test-classifyTurn.mjs`
- Modify: `extensions/auto-router.ts`
- Modify: `config.example.json`

### Requirements

1. **Pure helper `repeatedFailedToolCall(messages: readonly Message[], minRepeats: number)`:**
   - If `minRepeats <= 0`, return `null`.
   - Scan messages after the last `user` message:
     - From `assistant` messages whose `content` is an array, index `toolCall` blocks by `block.id` → `{ name: block.name, sig: block.name + ":" + stableStringify(block.arguments) }` (sort object keys in `stableStringify` so `{a:1,b:2}` matches `{b:2,a:1}`).
     - For each `toolResult` message after the last `user` message, look up `toolCallId` (falling back to `(m as { toolName?: string }).toolName` when `toolCallId` is absent in synthetic tests).
     - Track per-signature **consecutive** error counts (`isError === true` increments `counts.get(sig)`; a non-error result for `sig` resets `counts.delete(sig)`—matching `pi-learner` `CircuitBreaker` semantics without its parallel-call scalar bug!).
     - As soon as any signature reaches `count >= minRepeats`, return `{ toolName, count }`.
2. **Wire into `route()` continuation branch (`extensions/auto-router.ts`):**
   - Add `identicalErrorLimit: number` to `loopGate` config (default `2`, integer `>= 0`; `0` disables).
   - After `escalationTarget(...)` (deterministic `frontier` and `escalateAfterRequests` rungs) and **before** making an HTTP `classifyLoop` call:
     - When `CONFIG.loopGate` is enabled, `stickyFull` is escalatable (`!== strong`, `!== frontier`, `!== auditor`), and `repeatedFailedToolCall(request.messages, CONFIG.loopGate.identicalErrorLimit)` returns a match:
       - Escalate immediately to `CONFIG.models.strong` in **0 ms** (zero classifier latency!), update `state.model = CONFIG.models.strong`, and log:
         `{ sessionId: sid, reason: request.reason, source: "state", routed: CONFIG.models.strong, event: "identical_error_escalation", toolName: match.toolName, repeatCount: match.count, answers, toolErrors, note: ... }`.
3. **Tests in `bench/test-classifyTurn.mjs`:**
   - 2 consecutive identical failed tool calls (`bash` with same `{ command }`) escalate immediately to `strong` with **0 classifier HTTP calls**.
   - 2 failed calls to `bash` with **different** `{ command }` arguments do NOT trigger identical-error escalation (falls through to `classifyLoop` as before).
   - Parallel tool calls in one assistant turn (`call_1` fails, `call_2` succeeds, then `call_1` retried identically and fails) are tracked accurately by `toolCallId` without `call_2` wiping `call_1`'s failure count.
   - A succeeding retry of the same signature resets its consecutive count.

---

## Task 3: `scripts/router-insights.py` (Log + Session Cache/Outcome Joiner)

**Files:**
- Create: `scripts/router-insights.py`
- Modify: `package.json`

### Requirements

1. Zero-dependency Python 3 CLI (`scripts/router-insights.py`):
   - Flags: `--log ~/.pi/agent/auto-router.jsonl`, `--sessions ~/.pi/agent/sessions`, `--json`, `--self-check`.
   - Gracefully skips malformed JSONL lines and missing files (never crashes on legacy pre-upgrade log lines that lack `sessionId`, `pPivot`, or `event`).
2. **Four insight sections:**
   - **Routing & Short-Circuits:** Total fresh turns, counts/shares by `routed` model and `source` (`classifier`, `state`, `fallback`), `:high`/`:max` short-circuit count (classifier calls saved), and `pComplex` / `pResearch` / `pJudgment` spreads (`median`, `p90`) + borderline band (`0.4 <= p < 0.6` share, flagging when classifier re-benchmarking is needed).
   - **Stickiness & Topic Pivots:** Eligible follow-up turns (`stickyKept` boolean present or inferred), keep rate (`%`), `pPivot` spread (`median`, `p90`) split by `kept` vs. `pivoted`.
   - **Loop Gate & Escalations:** Counts of deterministic rung escalations, `identical_error_escalation` triggers (by `toolName`), and `loop_check` events (`keep` / `escalate` / `error` counts + `pLooping` `median`/`p90`/`max` + `latencyMs` `median`/`p90`/`max`).
   - **Direct Classifier (`event: "classify"`) + Session Join (`sessionId`):**
     - `event: "classify"` call count, `stopReason` breakdown, `latencyMs` spread.
     - Joins `sessionId` against `~/.pi/agent/sessions/*/*.jsonl` (`{"type":"session","id":...}` header + assistant message `usage: { input, output, cacheRead, cacheWrite }`) to report **prompt-cache hit ratio** (`cacheRead / (input + cacheRead + cacheWrite)`) across routed sessions and mid-turn human bail-out count on routed sessions!
3. **`--self-check`:** Builds synthetic `auto-router.jsonl` (covering legacy lines, fresh lines, `:high` short-circuits, `stickySession` keeps/pivots, `loop_check` keeps/escalates, `identical_error_escalation`, and `event: "classify"`) + synthetic `~/.pi/agent/sessions/proj/s1.jsonl` with matching `sessionId` and `cacheRead`/`cacheWrite` usage, asserting exact computed metrics and cleaning up its temp dir.
4. Wire `&& python3 scripts/router-insights.py --self-check` into `package.json` `"test"`.

---

## Task 4: Sync Docs, Config Example & Multi-Model Review

**Files:**
- Modify: `config.example.json` (add `loopGate.identicalErrorLimit: 2`, `classifier.logCalls: true`)
- Modify: `doc/design.md` (document evaluable log schema, `sessionId` join, `identicalErrorLimit`, `router-insights.py`, and byte-sync `# Full file` with `extensions/auto-router.ts`)
- Modify: `README.md` (document `python3 scripts/router-insights.py` and the two new config keys)

### Verification Gate

Run and confirm exit 0:
```bash
npm test && npm run typecheck && npm run check:doc
```
