# Classifier Expansion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the local OpenJev decision-model engine beyond model routing into four independent capabilities: proactive escalation, tool risk gating, answer judging, and multi-label guardrail tags.

**Architecture:** One shared non-generative classifier (`POST /v1/systemone`, free, ~0.2 s warm) serves four small, independent features. Items 2 and 5 extend `extensions/auto-router.ts` and its single fresh-turn classifier pass; item 3 is a new companion extension hooking `tool_call`; item 4 is a standalone CLI script. No feature depends on another; each ships working software alone.

**Tech Stack:** TypeScript (Pi extension API), Node ESM extraction tests (`bench/test-*.mjs`), Python 3 stdlib scripts (`urllib` only).

**Spec:** This document. Background: `doc/design.md`, `~/.pi/agent/auto-router.json`, decision log `~/.pi/agent/auto-router.jsonl`.

## Scope note

Item 1 (route subagent roles through `<provider>/auto`) is **already deployed and verified** (2026-12-14: `subagents.defaultModel` and all `agentOverrides` in `~/.pi/agent/settings.json` set to `enmaas/auto`; classifier-driven routes confirmed in the decision log). Items 2–5 are four independent subsystems; execute any subset, in any order.

## Global Constraints

- No new dependencies — Node/TS stdlib and Python stdlib only.
- All model backends (`enmaas/rits/*`) and the local classifier are zero-cost; optimize for correct tier, not token spend.
- The classifier is non-generative: every use is choice questions with probabilities; never ask it to produce text.
- Classifier failure must never fail a turn, block all tools, or crash the script: every consumer has a degrade path (fallback tier / fail-open gate / exit-with-message).
- Config parsing follows the existing `numberOr(value, fallback, min, max)` pattern in `loadConfig`; invalid optional blocks warn once and disable the feature, never the router.
- Tests are Node ESM scripts under `bench/` that extract a function verbatim from the `.ts` source via regex + `new Function` (pattern: `bench/test-isSteering.mjs`); each new test is appended to `package.json` `"test"`.
- `doc/design.md` embeds a byte-exact "Full file" block of `auto-router.ts`; after any edit to that file run `python3 scripts/check-doc-sync.py`. `extensions/risk-gate.ts` and `scripts/*.py` are NOT in that block.
- The decision log (`~/.pi/agent/auto-router.jsonl`) is append-only JSONL; new fields are optional keys so `frontier-spend.py` and existing parsers keep working.
- Commit after each task; sign with the configured GPG identity.

## Review Focus

Failure modes the tasks' tests do not exercise, most likely first:

1. **Classifier cold-start (~10–25 s once)** after idle — every feature's timeout must absorb or degrade, not hang the turn. Pinned in Task R2 (2 s gate timeout), Task J1 (script error exit), covered by existing `classifyTurn` 30 s timeout for Items 2/5.
2. **Malformed 200 body** (valid JSON, missing `probabilities`) — must degrade (fallback / unknown tag / allow), never throw. Pinned in Task E1 test (4), Task T1 test (b), Task J2 self-check.
3. **Concurrent subagent traffic** hitting the gate — the `tool_call` handler must not serialize or deadlock siblings beyond one `ctx.ui.confirm`. Pinned in Task R3 (single attempt, no retries).
4. **Log growth over months** — `frontierRequestsThisMonth` reads the whole file per frontier check; tags add ~150 B/line. Acceptable at current volume; noted in Task T4 docs.
5. **A `riskGate` false-positive blocking legitimate work** — `denyTools` is the only unconditional block; classifier `block` requires `pHigh >= 0.7`. Pinned in Task R1 boundary tests.

---

# Part A — Item 2: Proactive escalation

**Source draft:** the Item 2 draft (`7b44620a-..._worker_output.md` in `~/.pi/agent/sessions/--Users-jcallen-Development-pi-auto-router--/subagent-artifacts/`). Predict long turns at classification time.

### Task E1: Pure function `predictedLongModel` + config key

**Files:**
- Create: `bench/test-predictedLongModel.mjs`
- Modify: `extensions/auto-router.ts` (add `promoteLongAt` to `Config`, clamp in `loadConfig`, function above `struggleRepeats`, one-line call + log note in `route()` fresh-user arm, before `struggleRepeats`)
- Modify: `package.json`, `doc/design.md` (full-file block)

**Interfaces:**
- Produces: `predictedLongModel(model: string, pComplex: number, promoteLongAt: number, workhorse: string, strong: string): string`; config key `promoteLongAt: number` (default 0 = disabled, clamped to `[0, threshold]`).

- [ ] **Step 1: Write the failing test** — `bench/test-predictedLongModel.mjs`, extraction regex `/\/\*\* Fresh-turn promotion[\s\S]*?\n\}\n/`, strip type annotations, `new Function`. Cases: `promoteLongAt=0` → unchanged; pComplex below band → workhorse; in band → strong; researcher/auditor input → unchanged; `workhorse === strong` → unchanged.
- [ ] **Step 2: Run** `node bench/test-predictedLongModel.mjs` — expect FAIL "function not found".
- [ ] **Step 3: Implement** the 8-line function + `Config.promoteLongAt` + `Math.min(numberOr(parsedObject.promoteLongAt, 0, 0, 1), threshold)` in `loadConfig` + the one-line call and `note: "predicted long turn"` in `route()`.
- [ ] **Step 4: Run** `node bench/test-predictedLongModel.mjs` — expect PASS. Append to `package.json` `"test"` chain. Regenerate design.md full-file block.
- [ ] **Step 5:** `npm test && npm run typecheck && python3 scripts/check-doc-sync.py` — all green. Commit.

### Task E2: Route-level tests in `bench/test-classifyTurn.mjs`

**Files:** Modify `bench/test-classifyTurn.mjs`, `extensions/auto-router.ts` (only if E1's wiring missed), `doc/design.md`.

- [ ] **Step 1: Add 4 failing scenarios** via `loadExtension(tag, overrides)` + fetch stub: (1) `promoteLongAt: 0.3`, pComplex 0.4 → routed strong, log line carries the note; (2) pComplex 0.2 → workhorse; (3) key absent, pComplex 0.4 → workhorse (back-compat); (4) `promoteLongAt: 0.9` vs `threshold: 0.5` → workhorse (clamp).
- [ ] **Step 2:** Run — expect 4 FAILs.
- [ ] **Step 3:** Fix wiring only (function already exists from E1).
- [ ] **Step 4:** `npm test && npm run typecheck && python3 scripts/check-doc-sync.py`. Commit.

### Task E3: Calibration tooling

**Files:** Modify `scripts/session-audit.py` (`--dump-turns PATH` + `--self-check` case), Create `bench/calibrate-predicted-long.mjs`.

**Interfaces:**
- Produces: `session-audit.py --dump-turns out.jsonl` writes `{"prompt": <16k-truncated last user text>, "answers": <count>}` per turn; `calibrate-predicted-long.mjs <dump.jsonl> [--candidates 0.2,0.25,0.3,0.35,0.4,0.45,0.5] [--long-at 10]` prints per-candidate: promoted share, recall of long turns, wasted-strong share. Reads `~/.pi/agent/auto-router.json` for endpoint (plain `fetch`, no extension imports).

- [ ] **Step 1:** Add `--dump-turns` to `session-audit.py` with a `--self-check` round-trip case; run self-check — expect PASS.
- [ ] **Step 2:** Write `bench/calibrate-predicted-long.mjs` (reads dump, POSTs each prompt once, prints the candidate table; classifier-down → exit 1 with message).
- [ ] **Step 3:** `python3 scripts/session-audit.py --dump-turns /tmp/turns.jsonl && node bench/calibrate-predicted-long.mjs /tmp/turns.jsonl` — table prints. Commit.

### Task E4: Calibrate and document the default

**Files:** Modify `config.example.json` (add `"promoteLongAt": <calibrated>`), `README.md` (field doc), `doc/design.md` (routing-table row + calibration method).

- [ ] **Step 1:** Run E3 on the reference sessions; pick the value catching ≥ half of the ≥10-answer pool while promoting < 20% of turns (adjust from the actual table; if the table is flat, fall back to the plan-B `effort` question — see draft Open questions).
- [ ] **Step 2:** Ship the value in `config.example.json` (code default stays 0). `npm test && npm run check:doc`. Commit.

---

# Part B — Item 3: Risk gating (`extensions/risk-gate.ts`)

**Source draft:** the Item 3 draft (`eef6a13d-..._worker_output.md`, same dir). Verified hook: `pi.on("tool_call")` with `event.input` (not `event.args`), return `{ block: true, reason }`, `ctx.ui.confirm` for the confirm tier. Fail-open on classifier outage.

### Task R1: Pure function `decide()`

**Files:** Create `bench/test-decide.mjs`, Create `extensions/risk-gate.ts` (function only).

**Interfaces:**
- Produces: `decide(p: { low: number; medium: number; high: number } | null, config: { blockAt: number; confirmAt: number; fallback: "allow" | "confirm" }): "allow" | "confirm" | "block"`.

- [ ] **Step 1: Write failing test** — extraction regex `/\/\*\* Risk decision[\s\S]*?\n\}\n/`; cases: `high=0.8 ≥ blockAt=0.7` → block; `high=0.5 ≥ confirmAt=0.4` → confirm; `high=0.1` → allow; `p=null` with fallback allow → allow; `p=null` with fallback confirm → confirm; `high === blockAt` boundary → block. Append to `package.json` `"test"`.
- [ ] **Step 2:** Run — FAIL "decide not found".
- [ ] **Step 3:** Implement `decide()` in `extensions/risk-gate.ts`.
- [ ] **Step 4:** `node bench/test-decide.mjs` — PASS. Commit.

### Task R2: Config + classifier call + `tool_call` hook

**Files:** Modify `extensions/risk-gate.ts`; Create config parsing + hook registration.

**Interfaces:**
- Consumes: `decide()` (R1), `~/.pi/agent/auto-router.json` `classifier.*` + new `riskGate` block.
- Produces: `loadRiskConfig(): RiskConfig | null` (absent/invalid block → null, register no handler); `classifyRisk(toolName, input, signal)` — single POST, `AbortSignal.timeout(2000)`, one attempt, no retries; JSONL gate log `{ gate: toolName, decision, pHigh }` to the configured log file.

- [ ] **Step 1: Implement** `riskGate` config block parsing (`enabled: true`, `blockAt: 0.7`, `confirmAt: 0.4`, `allowTools: ["read","grep","find","ls"]`, `denyTools: []`, `onClassifierDown: "allow"`; clamp `0 <= confirmAt <= blockAt <= 1`, invalid ordering → warn + disable; tool in both lists → deny wins), then the hook: `denyTools` → block without classifier; `allowTools` → pass without classifier; else `classifyRisk` → `decide` → confirm via `ctx.ui.confirm` (declined → block "user declined") / block "risk: high" / error-null → `onClassifierDown` fallback. Any handler throw → log + `undefined` (allow).
- [ ] **Step 2:** `npm run typecheck && npm test`. Commit.

### Task R3: Config example + docs

**Files:** Modify `config.example.json` (add `riskGate` block), `doc/design.md` (new "Risk gating" section: hook citation, fail-open rationale, 2 s timeout, parallel-sibling note). Do NOT touch the auto-router full-file block.

- [ ] **Step 1:** Add both; `python3 scripts/check-doc-sync.py && npm test` — green. Commit.

---

# Part C — Item 4: Answer judging (`scripts/judge.py`)

**Source draft:** the Item 4 draft (`a2557d4c-..._worker_output.md`, same dir).

### Task J1: Script + self-check

**Files:** Create `scripts/judge.py`.

**Interfaces:**
- Produces: CLI `judge.py --task "..." --answer a.txt [--answer b.txt ...] [--model OpenJev-Flash-9B-MLX-4bit]` — reads endpoint/key from `~/.pi/agent/auto-router.json` like `bench-router.py`; one `better: a|b|tie` choice question per adjacent pair plus a `confidence` question; prints per-pair probabilities and the verdict; `--self-check` runs two synthetic answers (one clearly better), asserts the verdict, exits non-zero on mismatch or classifier-down.

- [ ] **Step 1: Write the `--self-check` assertions first** (inside the script): verdict picks the clearly-better answer; malformed body → exit 1 with message, no traceback.
- [ ] **Step 2:** Run `python3 scripts/judge.py --self-check` — FAIL (script missing).
- [ ] **Step 3:** Implement: `urllib` only, pairwise questions payload `better: {a: "...", b: "...", tie: "..."}` + `confidence: {sure: "...", unsure: "..."}`; ties and low confidence reported as `tie` with probabilities printed.
- [ ] **Step 4:** `python3 scripts/judge.py --self-check` — PASS. Commit.

### Task J2: README note

**Files:** Modify `README.md` (usage example, one line on wiring as a council/subagent judge).

- [ ] **Step 1:** Add; `python3 scripts/check-doc-sync.py` unaffected. Commit.

---

# Part D — Item 5: Multi-label guardrail tags

**Source draft:** the Item 5 draft (`d2c5b00f-..._worker_output.md`, same dir). Recommendation: **Option A** — extend `classifyTurn`'s single pass; tags parse outside the required-answer retry logic; missing tag → `"unknown"`, zero retries.

### Task T1: `bench/test-classifyTurn.mjs` scenarios (failing first)

**Files:** Modify `bench/test-classifyTurn.mjs` (later `extensions/auto-router.ts`, `doc/design.md`).

- [ ] **Step 1: Add 5 failing scenarios** with `tags: { enabled: true, list: [...] }`: (a) full answers → `state.tags` maps yes/no at 0.5, log line carries `tags`, exactly 1 classifier call; (b) no tag answers → all `"unknown"`, `source === "classifier"`, exactly 1 call (no retry); (c) `tags` block absent → no `tags` field, routes byte-identical; (d) `list: ["not_a_tag"]` → router registers, warns, tags disabled; (e) classifier down → fallback route, no tags.
- [ ] **Step 2:** Run — expect 5 FAILs. Commit (test-first commit is fine).

### Task T2: Implement tags in `auto-router.ts`

**Files:** Modify `extensions/auto-router.ts`, `doc/design.md` (full-file block).

**Interfaces:**
- Produces: `TAG_QUESTIONS: Record<string, {type:"choice",instructions,criteria:{no,yes}}>` (five tags: `touches_auth`, `touches_database`, `touches_deploy`, `security_sensitive`, `docs_only`); `readTags(answers, list, threshold): Record<string, "yes"|"no"|"unknown">`; `Config.tags?: { enabled: boolean; list: string[] }`; `Verdict.tags?` and `RouterState.tags?`; `tags` key in the fresh-turn log entry (omitted when absent).

- [ ] **Step 1:** Implement `TAG_QUESTIONS` (exact criteria text from the draft), `readTags`, config parsing (unknown names warn + drop; empty list disables), tag questions spread into `classifyOnce`'s `questions`, `readTags` on the success path only, state + log wiring. Retry logic stays driven by pComplex/pResearch/pJudgment only.
- [ ] **Step 2:** `npm test && npm run typecheck && python3 scripts/check-doc-sync.py` — green. Commit.

### Task T3: Config example + docs

**Files:** Modify `config.example.json`, `doc/design.md` (Classifier protocol: tags payload, `"unknown"` rule; State model line).

- [ ] **Step 1:** Add; `npm test && npm run check:doc`. Commit.

### Task T4: Benchmark re-check

**Files:** none (run only).

- [ ] **Step 1:** `python3 bench/bench-router.py` with tags enabled — confirm mean |ΔP(complex)| stays near the 0.069 reference; if diluted, gate tags off in the example config and record the finding. Commit findings to `doc/design.md` Open questions if needed.
