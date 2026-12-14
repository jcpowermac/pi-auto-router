# `pi-auto-router` Review & Local Classifier Playbook

## Executive Verdict

- **Per-turn prompt classification (as built today): Stop.** First-message text does not predict coding turn length, switching models every turn breaks KV/prompt caching, and 74% of live classifier calls were overridden by `thinkingLevel: high`.
- **Mid-turn model escalation: Keep, but change the trigger.** Escalating at `escalateAfterRequests: 10` hits 35.4% of normal coding turns; escalate on **looping/error symptoms** or marathon turns (`>= 40–50`), not raw step count.
- **Jev-like classifier on this machine: Keep and re-aim.** Register the configured `/v1/systemone` endpoint as a first-class Pi `classifier` provider (`extensions/classifier-provider.ts` -> `ctx.modelRegistry` + `codemode`), switch routing to **phase-locked + loop-detection**, and use `models.classify()` for zero-context batch triage.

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

### Why Pi cannot see your local classifier yet

Running `models.getAvailableOfType("classifier")` in `codemode` on this machine currently returns `[]`. `pi-auto-router` calls `http://127.0.0.1:8000/v1/systemone` via a private `fetch()` instead of registering `oMLX` with Pi's `modelRegistry` (`pi.registerProvider()` with `type: "classifier"`), or serving the GGUF via `llama.cpp >= 0.6.0` (`/login llama.cpp`, which auto-registers decision models under `/v1/systemone`).

---

## Part 3: Five Good Ways to Use the Local Classifier on This Machine

### 1. Register a backend-agnostic Pi `classifier` provider (~45 minutes)

Expose your configured `/v1/systemone` Jev-like model (`oMLX`, `llama.cpp`, or remote System One server) through `pi.registerProvider()` (`extensions/classifier-provider.ts`, default provider `"jev"`) so both `ctx.modelRegistry.classify()` (in extensions) and `models.getAvailableOfType("classifier")` / `models.classify()` (in `codemode`) work everywhere in Pi.

- **Payoff:** Deletes custom HTTP/retry plumbing from `auto-router.ts` and unlocks local $0 classification for every skill, MCP workflow, and `codemode` script on this machine.

### 2. Upgrade `auto-router.ts` to phase-locked routing + symptom-based loop escalation (~1.5 hours)

Combine Pi's `jev-router.ts` pattern with an OpenJev stuckness check:

1. **Skip `classifyTurn()` when `:high` or `:max` is selected** (fixes the 74% wasted calls immediately).
2. **Classify once at session start** (or only on `:low`/`:medium`) and keep that model sticky across turns to preserve the prompt cache.
3. **Classify mid-turn *struggle*, not raw turn count:** When a turn passes `>= 12` answers **or** `>= 2` `isError` tool results, send the last 3 tool calls + outcomes (~2 KB) to OpenJev:
   - `progressing`: reading new files, fixing distinct test failures, advancing steps
   - `looping`: repeating edits, re-running failing commands without new information, oscillating
   - Escalate to `strong` / `frontier` only when `P(looping) >= 0.7` (plus keep `afterRequests: 50` as hard ceiling).
4. **Topic-pivot check on new user turns:** One `bool` question comparing `{ priorGoal, newPrompt }` (`same_task` vs `new_architecture_problem`) so a cheap implementation model hands back to `strong` only when you genuinely pivot tasks.

### 3. Noise-gate `codemode` batch triage for Prow, GitHub PRs, and Web Search (~1 hour)

Once the classifier provider is registered in `models`, `codemode` scripts can fan out `models.classify()` over noisy operational data before returning text to the main session:

- **Prow / CI triage:** Classify 20 failed build log tails into `infra_flake`, `compile_test_bug`, or `timeout` with confidence scores before reading full logs.
- **PR comment triage (`address-review-pr`):** Score 30 review comments on `actionable_code_change` (`bool`) + `severity` (`score`), returning only real items into context.
- **Web search / must-gather:** Filter 20 fetched passages by `answers_claim` (`bool`) before summarizing.

### 4. Review-loop convergence gate for `pi-subagents` (~1 hour)

Your session history has 130 `reviewer` subagent runs. Instead of parsing prose critiques with regexes or burning another chat turn to decide whether to re-run a worker, pass `{ diffSummary, reviewOutput }` to OpenJev (`ctx.modelRegistry.classify()` or `scripts/judge.py`):

- `verdict`: `ship` / `minor_nits_only` / `blocking_defect`
- Gate automated fix loops on `P(blocking_defect) >= 0.6`.

### 5. Pairwise best-of-N candidate selection (`scripts/judge.py`, already built — ~30 minutes to wire into `codemode`)

`scripts/judge.py` already runs position-debiased (`A,B` + `B,A`) pairwise evaluation in two forward passes with zero generated tokens. Exposing that helper over `models.classify()` lets council/subagent workflows pick between two competing patches or plans locally without paying a frontier judge model.

---

## Recommended Implementation Order

1. **Quick cleanup (~15 min):** Short-circuit `classifyTurn()` when `escalated` is true in `extensions/auto-router.ts`, remove `tags` and `risk-gate.ts`, and raise raw `escalateAfterRequests` until loop-classification replaces it.
2. **Provider promotion (~45 min):** Add `extensions/classifier-provider.ts` calling `pi.registerProvider(providerId, ...)` so `models.getAvailableOfType("classifier")` returns any configured Jev-like `/v1/systemone` model in `codemode` and extensions.
3. **Symptom-based escalation (~1 hr):** Replace blind 10-step escalation with the OpenJev `progressing` vs. `looping` classifier triggered on tool errors or long turns.
