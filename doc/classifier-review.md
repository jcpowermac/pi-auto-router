# `pi-auto-router` Review & Local Classifier Playbook

## Executive Verdict

- **Per-turn prompt classification (as built today): Stop.** First-message text does not predict coding turn length, switching models every turn breaks KV/prompt caching, and 74% of live classifier calls were overridden by `thinkingLevel: high`.
- **Mid-turn model escalation: Keep, but change the trigger.** Escalating at `escalateAfterRequests: 10` hits 35.4% of normal coding turns; escalate on **looping/error symptoms** or marathon turns (`>= 40–50`), not raw step count.
- **Jev-like classifier on this machine: Keep and re-aim.** Register the configured `/v1/systemone` endpoint as a first-class Pi `classifier` provider (`extensions/classifier-provider.ts` -> `ctx.modelRegistry` + `codemode`), switch routing to **phase-locked + loop-detection**, and use `models.classify()` for zero-context batch triage.

Status: all three verdicts are implemented on `feat/local-classifier-suite` —
the provider, `stickySession` phase-locking, the `loopGate` symptom check, the
`:max`/`:xhigh` short-circuit, `escalateAfterRequests: 25` in
`config.example.json`, `scripts/codemode-triage.mjs`, and
`scripts/review-gate.mjs`. See
[Implemented Architecture](#implemented-architecture-on-featlocal-classifier-suite)
below.

> **Addendum 2026-12-15 — the `:high` short-circuit was narrowed to `:max`/`:xhigh`.**
> Everything above and below is the 2026-12-14 record and is kept as history.
> `:high` now runs the classifier like any fresh turn: a `complex` verdict, a
> judgment verdict with `models.auditor` set, or a web-research verdict still
> wins, and the strong model is only the default when nothing else fires. That
> restores the research/audit routes at `:high` and gives back most of the
> 74% wasted-call saving on `:high` turns — classifier volume rises again and
> `:high` pays 0.5-3 s warm prefill latency it did not pay before. Only
> `:max`/`:xhigh` short-circuit now.

---

## Part 1: Does Current Classification & Escalation Make Sense?

### 1. Why per-turn prompt classification fights coding agents

1. **Initial prompt text does not predict coding effort (`doc/design.md:78-89`).** Calibration across 1,600 real turns (`scripts/session-audit.py --dump-turns` + `bench/calibrate-predicted-long.mjs`) showed `pComplex` is uncorrelated with turn length: the best threshold (`0.05`) recalled only 40.7% of `>= 10`-answer turns while promoting 39.1% of all turns (36–45% precision vs. a 35% base rate), forcing `promoteLongAt: 0`.
2. **Model ping-pong destroys prompt caching.** Coding sessions accumulate 50k–150k tokens of system prompts, skills, and file reads. Flipping `workhorse → auditor → strong` across turns forces full-transcript prefill misses that cost more time (and API cache-write spend) than staying on one model.
3. **74% of live classifier calls were discarded (`extensions/auto-router.ts:615-626`).** In `~/.pi/agent/auto-router.jsonl`, 53 of 72 `classifier` calls ran with `thinkingLevel: high` (`escalated: true`), which forces `strong` and suppresses `workhorse`, `researcher`, and `auditor`—after still paying local 9B prefill latency (0.5–3 s warm, 10–25 s cold) and ~6 GB of resident memory.
4. **Role routing already solves specialization (`settings.example.json`).** Across 212 subagent runs on this machine (`worker`, `reviewer`, `researcher`, `evidence-auditor`, `scout`, `oracle`), role pinning picks the right model in 0 ms with isolated context windows.

### 2. Why escalation makes sense only as a symptom/marathon circuit breaker

1. **`escalateAfterRequests: 10` fires on healthy work.** `scripts/session-audit.py` across 353 sessions (2,136 main-session turns) shows median 6 answers/turn, **35.4% (756 turns) reaching `>= 10`**, 15.0% reaching `>= 20`, and 3.4% reaching `>= 50`. Actual human mid-turn model switches (`Bail-outs`) occurred in **1.2% (26 turns)**.
2. **Step count measures size, not failure.** A 15-step `read → edit → test` turn is normal progress; 3 repeated tool errors or identical edits in a row is struggle.
3. **The `frontier` backstop (`afterRequests: 50` + monthly budget cap + manual `:max`) works** when free/flat-rate gateway tiers handle 97% of turns and the paid seat is reserved for real marathons or explicit human `:max`.

### 3. Current features to cut

1. **`tags` (`extensions/auto-router.ts:87-115`):** Logged to JSONL, read by nothing.
2. **`extensions/risk-gate.ts`:** Adds up to 2 s on non-read tool calls, fails open on timeout, and asks a 4-bit 9B model to judge raw tool JSON (0 triggers in live logs) where deterministic `bash` command rules run in <1 ms and cannot be prompt-injected.

---

## Part 2: Why Pi Has First-Class `classifier` Models

Pi treats decision models (`type: "classifier"`, System One protocol) as a separate primitive from chat models (`docs/models.md#use-decision-models`, `docs/codemode.md`, `docs/virtual-models.md`, `examples/extensions/jev-router.ts`) for three reasons:

1. **Zero-token, calibrated probabilities in one prefill pass.** A System One model (`choice`, `bool`, `score`) generates 0 output tokens and returns normalized probabilities in a single forward pass—ideal for thresholds, ranking, and routing gates where a chat LLM would burn reasoning tokens and hallucinate JSON formatting.
2. **In-sandbox batch filtering before context enters the main LLM (`codemode`).** Inside `codemode`, scripts call `models.classify(model, { state, questions })` across dozens of tool outputs in parallel and return only high-probability hits—keeping raw logs, search snippets, and PR noise out of the expensive chat model's context window.
3. **Phase-locked session routing (`examples/extensions/jev-router.ts`).** Pi's own reference `jev-router.ts` does **not** re-classify every turn:
   - It classifies **once per session** (`if (!state)`) to pick the planning model.
   - It stays on that planning model through exploration and the **first successful `edit` or `write`**.
   - It then flips **once** (`planning → implementation`) to a fast model for the rest of the session—explicitly bounding the session to **one prompt-cache miss**.

### Why Pi could not see your local classifier before this branch

Before `feat/local-classifier-suite`, running `models.getAvailableOfType("classifier")`
in `codemode` on this machine returned `[]`: `pi-auto-router` called
`http://127.0.0.1:8000/v1/systemone` through a private `fetch()` instead of
registering the server with Pi's `modelRegistry`. `extensions/classifier-provider.ts`
closes that gap: it registers the configured Jev-like `/v1/systemone` endpoint
(oMLX, `llama.cpp >= 0.6.0`, vLLM, or a remote gateway) as a first-class Pi
`classifier` provider (`classifier.provider`, default `"jev"`;
`classifier.enabled: false` unregisters it), so `ctx.modelRegistry.classify()`
in extensions and `models.classify()` / `models.getAvailableOfType("classifier")`
in `codemode` all see it.

---

## Part 3: Five Good Ways to Use the Local Classifier on This Machine

### 1. Register a backend-agnostic Pi `classifier` provider — **implemented** (`extensions/classifier-provider.ts`)

The configured `/v1/systemone` Jev-like model (`oMLX`, `llama.cpp`, or remote
System One server) is registered through `pi.registerProvider()` under
`classifier.provider` (default `"jev"`) so both `ctx.modelRegistry.classify()`
(in extensions) and `models.getAvailableOfType("classifier")` /
`models.classify()` (in `codemode`) work everywhere in Pi.

- **Payoff:** local $0 classification works for every skill, MCP workflow, and
  `codemode` script on this machine (`auto-router.ts` keeps its own direct
  `/v1/systemone` post so partial optional answers degrade cleanly without
  double-counting router turns as direct `event: "classify"` calls).

### 2. Upgrade `auto-router.ts` to phase-locked routing + symptom-based loop escalation — **implemented** (`stickySession` + `loopGate` + the `:high` short-circuit)

Pi's `jev-router.ts` pattern plus the OpenJev stuckness check, as shipped:

1. **Skip `classifyTurn()` when `:high`, `:xhigh`, or `:max` is selected and no
   `tags` block is on** (fixes the 74% wasted calls immediately). *Narrowed
   2026-12-15 to `:max`/`:xhigh` only — see the addendum above; `:high`
   classifies and defaults to strong.*
2. **Keep the model sticky across turns** (`stickySession`): on a fresh,
   non-escalated turn the same classifier pass answers one `pivot` question
   (`same_task` vs `new_topic`), and `P(new_topic) < pivotThreshold` keeps the
   previous turn's model to preserve the prompt cache.
3. **Classify mid-turn *struggle*, not raw turn count:** consecutive identical
   failed tool calls (`loopGate.identicalErrorLimit`, default 2) escalate to
   `strong` immediately in **0 ms** without a classifier call; otherwise, after
   `loopGate.afterRequests` answers (default 12) **or** `loopGate.afterErrors`
   failed tool results (default 2), the classifier sees a short turn trace and
   answers `progressing` vs `looping`; `P(looping) >= loopGate.threshold`
   escalates to `strong`, with `frontier.afterRequests: 50` kept as the hard
   ceiling and `escalateAfterRequests` raised to 25 in `config.example.json`.
4. **Topic-pivot check on new user turns:** the `stickySession` pivot question
   above; the raw-count default stays only as the code fallback.

### 3. Noise-gate `codemode` batch triage for Prow, GitHub PRs, and Web Search — **implemented** (`scripts/codemode-triage.mjs`)

With the classifier provider registered in `models`, `codemode` scripts fan out `models.classify()` over noisy operational data before returning text to the main session:

- **Prow / CI triage:** Classify 20 failed build log tails into `infra_flake`, `compile_test_bug`, or `timeout` with confidence scores before reading full logs.
- **PR comment triage (`address-review-pr`):** Score 30 review comments on `actionable_code_change` (`bool`) + `severity` (`score`), returning only real items into context.
- **Web search / must-gather:** Filter 20 fetched passages by `answers_claim` (`bool`) before summarizing.

### 4. Review-loop convergence gate for `pi-subagents` — **implemented** (`scripts/review-gate.mjs`)

Your session history has 130 `reviewer` subagent runs. Instead of parsing prose critiques with regexes or burning another chat turn to decide whether to re-run a worker, `scripts/review-gate.mjs review` passes `{ diffSummary, reviewOutput }` to the classifier (`ctx.modelRegistry.classify()` or direct URL):

- `verdict`: `ship` / `minor_nits_only` / `blocking_defect`
- Gate automated fix loops on `P(blocking_defect) >= 0.6`.

### 5. Pairwise best-of-N candidate selection (`scripts/judge.py`, already built — wired into `scripts/review-gate.mjs judge`)

`scripts/judge.py` runs position-debiased (`A,B` + `B,A`) pairwise evaluation in two forward passes with zero generated tokens; `scripts/review-gate.mjs judge` is the dependency-free JS port for pi-subagents review flows, so council/subagent workflows pick between two competing patches or plans locally without paying a frontier judge model.

---

## Implemented Architecture on `main`

1. **Quick cleanup:** done. `classifyTurn()` short-circuits when `escalated` is
   true and no `tags` block is on; `tags` ships `enabled: false` in
   `config.example.json` (logging-only, no routing rule reads it);
   `risk-gate.ts` stays an opt-in sibling extension. Raw `escalateAfterRequests`
   is raised to 25 in `config.example.json` with `loopGate` in front of it.
2. **Provider promotion:** done. `extensions/classifier-provider.ts` calls
   `pi.registerProvider()` so `models.getAvailableOfType("classifier")` returns
   any configured Jev-like `/v1/systemone` model in `codemode` and extensions
   (`classifier.provider`, default `"jev"`; `classifier.enabled: false`
   unregisters it), logging metadata-only `event: "classify"` lines.
3. **Symptom-based escalation & evaluable telemetry:** done. `loopGate`
   (including 0 ms `identicalErrorLimit` escalation on repeated identical tool
   failures, plus logged `event: "loop_check"` calibration lines) replaces blind
   10-step escalation as the primary trigger, backed by `stickySession`
   phase-locking (`pPivot` + `stickyKept`), `sessionId` log correlation,
   `scripts/router-insights.py` (joining router logs to `~/.pi/agent/sessions`
   for prompt-cache hit rates), and the 8-suite unit gate (`bench/test-*.mjs`,
   483 assertions + 3 Python `--self-check` gates) plus the Pi 1.10.0 `--strict`
   typecheck.
