# Symptom-gated frontier escalation

**For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** auto-escalation into the frontier happens only on demonstrated strong-model struggle or genuine long strong-model work — never because of cheap poll-counting. Reproduces from the 2026-12-16 release-repo incident: a CI-watch turn on glm-5-3 hit `loopGate` at 18 answers, hopped to DeepSeek (strong), then the flat 25-answer count fired the frontier rung 54 s later and burned a monthly slot on an errored call; stickySession then pinned neon for all follow-ups.

**Architecture:** three touch points in `extensions/auto-router.ts`. (1) `escalationTarget`: the frontier rung counts only `models.strong` answers this turn, not all answers. (2) The two symptom-based guards (`identicalErrorLimit`, `loopGate`) stop skipping the strong model and instead target `strong → frontier` (cap-checked). (3) stickySession never keeps/steers into the frontier model. Tests in `bench/test-classifyTurn.mjs`. Docs: `doc/design.md`, `config.example.json`, live `~/.pi/agent/auto-router.json`.

**Tech Stack:** Plain TS extension; `node bench/test-classifyTurn.mjs` and `npm test`.

**Evidence (router log `~/.pi/agent/auto-router.jsonl` + session `01a27fdf…`):**
- `17:58` loop_check pLooping=0.53 keep; `18:14:34` pLooping=0.718 → glm→DeepSeek (free, correct call); `18:15:28` answers=25 → neon; neon's first call 400'd (missing `thought_signature`); sticky kept neon for 4 follow-ups + 1 steer (`19:48/19:50/19:55/19:56/20:00`).
- Every auto frontier fire to date was a count artifact; zero were "deep complex work." Manual `/model` neon sessions show no router interference.
- `design.md:127` already specifies `frontier.afterRequests: 50` as a marathon backstop — `config.example.json` drifted to 25 (equal to `escalateAfterRequests`, making the frontier fire with no strong trial at all when the sticky was already strong).

**Decisions locked with the user (2026-12-16):**
- Strong-scoped `frontier.afterRequests` = **20** (20 strong-model answers in one turn).
- Symptom guards (identical-error, loopGate) may promote `strong → frontier`.
- CI-polling must never fire the rung: polls produce no failed calls and no "looping" verdicts, so it doesn't.

**Out of scope / non-goals:** trace result-delta, a "monitoring" classifier class, poll exclusion from answer counts, clamp/warning at load, live error-based spend accounting, the `thought_signature` 400 itself (provider/adapter issue — file separately). The mid-turn `thought_signature` risk on strong→frontier switches remains; this plan reduces frequency, does not eliminate it.

**Assumptions (verify in Task 1):**
- ~~`Message.model` carries the full id~~ **(neon-corrected)**: assistant messages at route time split `provider` and `model` (`pi-ai` `AssistantMessage`); the full id must be rebuilt as `${provider}/${model}`. Test fixtures emit that shape.
- Test fixtures must set `model` on assistant messages for the new counting tests; existing `turnMessages` does not — extend it.

---

### Task 1: `strongAnswersThisTurn` helper

**Files:** Modify `extensions/auto-router.ts`

- [ ] Add a full-id resolver and helper after `answersThisTurn` (~`:358`). **P0:** `AssistantMessage` splits `provider` and `model` — at runtime `m.model` is bare (`rits/deepseek-ai/…`, session `01a27fdf…jsonl:74`), while `CONFIG.models.strong` is `provider/id`. Compare resolved full ids or the counter is silently always 0:
```ts
/** Full provider/model-id at route time: bare `model` plus `provider` when
 * present; already-prefixed strings pass through. */
function fullModelId(m: Message): string | undefined {
	if (typeof m.model !== "string") return undefined;
	const provider = (m as { provider?: string }).provider;
	return provider && !m.model.startsWith(provider + "/") ? `${provider}/${m.model}` : m.model;
}

/** Answers this turn from the strong model only — the struggle signal for
 * frontier promotion. Counting workhorse/researcher answers would let cheap
 * polling loops trip the frontier rung (see 2026-12-16 release-session
 * incident). Stateless, like answersThisTurn. */
function strongAnswersThisTurn(messages: readonly Message[]): number {
	let count = 0;
	for (let i = lastUserIndex(messages) + 1; i < messages.length; i++) {
		if (messages[i].role === "assistant" && fullModelId(messages[i]) === CONFIG!.models.strong) count++;
	}
	return count;
}
```
- [ ] Note (pre-existing, out of scope): `struggleRepeats` (`:727`) has the same bare-`model` comparison — flag to the user, do not fix here.

### Task 2: `escalationTarget` — strong-scoped frontier rung

**Files:** Modify `extensions/auto-router.ts` (`escalationTarget`, `:757-781`)

- [ ] Keep `answers` — it still feeds the workhorse→strong rung at `:777` (`answers >= CONFIG!.escalateAfterRequests`). Add a `strongAnswers` parameter and change only the frontier rung condition (`:768`) from `answers` to `strongAnswers`. Neon-verified: replacing `answers` wholesale kills workhorse→strong escalation (or fails tsc).
- [ ] Keep: frontier-first ordering (now safe: workhorse-stuck turns reach strong via the strong rung only when `stickyFull !== strong`; a strong-sticky turn simply waits for symptoms or 20 strong answers), monthly cap check, `capped` note behavior, auditor exemption.
- [ ] Update semantics comment above `escalationTarget`: the frontier rung counts strong-model answers in this turn.

### Task 3: symptom guards target `strong → frontier`

**Files:** Modify `extensions/auto-router.ts` (loopGate + identical-error block, `:886-960`)

- [ ] **P0 — scope symptom counts to the strong segment when sticky is strong.** `repeatedFailedToolCall` (`:411`) and the loopGate `afterRequests`/`afterErrors` counts scan from `lastUserIndex`, so after a workhorse→strong hop the first strong continuation would instantly re-match workhorse's failures/answers and bounce straight to frontier. Add `strongSegmentStart(messages)`: index of the first assistant message after the last user message whose `fullModelId === CONFIG!.models.strong` — **if no strong assistant message exists yet this turn, return `messages.length` (empty segment)**, never the turn start: the strong model hasn't acted yet, so nothing from the workhorse era may count against it (else the first strong continuation after a hop double-counts stale failures and 0-ms-bounces to frontier — 2026-12-16 re-review finding). When `stickyFull === CONFIG!.models.strong`, both guards count only messages at/after that index (slice the array passed to `repeatedFailedToolCall`/`toolErrorsThisTurn`/`answersThisTurn` for the loopGate eligibility tests — but keep the full trace for `recentTurnTrace`, last 6 messages is already tight). Also skip `loopGate` entirely when `!CONFIG!.frontier` or the cap is gone and the sticky is strong: with nowhere to escalate to, the check buys a classifier call and nothing else.
- [ ] Extract `oneRungUp(current: string): string | null`: `current !== strong && current !== frontier && current !== auditor` → `strong`; `current === strong && CONFIG!.frontier && frontierBudgetLeft()` → `frontier.model`; else `null`. (No shared `frontierOrStrong` — four lines inline.)
- [ ] **Identical-error block:** drop `stickyFull !== CONFIG!.models.strong` from the eligibility test. Target via `oneRungUp(stickyFull)`. Workhorse → strong unchanged; strong → frontier when configured + budget; workhorse whose strong rung just fired is NOT double-bounced (see segment scoping above). Note string when target is frontier: `` `${count} identical failed ${toolName} calls; escalating to ${frontier.model}` ``. No promotion → no log (unchanged).
- [ ] **loopGate block:** drop `stickyFull !== CONFIG!.models.strong` from the eligibility test (keep `!== frontier` and `!== auditor`) when a frontier tier exists and `frontierBudgetLeft()`; otherwise skip the gate on strong turns entirely (no classifier call). On pLooping ≥ threshold with strong sticky: escalate to frontier (if budget left, checked at firing time) else stay strong. `event: loop_check` log unchanged; escalation line `routed` = target. Cooldown bookkeeping unchanged. Workhorse/researcher → strong unchanged.
- [ ] Keep both guards' precedence: identical (0 ms) → loopGate → count rung.

### Task 4: stickySession never pins the frontier

**Files:** Modify `extensions/auto-router.ts` (`:602-611` pivot question, `:963-966` isSteering, `:1028-1035` keep)

- [ ] Pivot question guard: also require `request.state?.model !== CONFIG!.frontier?.model` before setting `prevText` (don't spend a pivot answer then discard it).
- [ ] `isSteering` path: if `request.state?.model === CONFIG.frontier?.model`, fall through (do not return the frontier state) — an aborted frontier turn must not re-route to frontier on the next user message. (The fall-through lands on the fresh-turn classifier path; a same-task non-complex verdict will route to workhorse — intended: frontier is not contagious.)
- [ ] sticky keep: add `request.state.model !== CONFIG.frontier?.model` to the keep condition (`:1028`).
- [ ] Fix the manual-`max` note: `RouterState` has no manual/auto flag, so once thinking level drops (e.g. steering at `:low`) bullets 1–3 unpin a manual-max frontier turn. That's accepted — manual `max` guarantees the *turn*, not the session; do not add a flag for it (gold-plating). Doc wording in Task 5 must say "max pins the turn; a later non-max turn may route away".

### Task 5: config

**Files:** Modify `config.example.json`, `~/.pi/agent/auto-router.json`

- [ ] `config.example.json`: `"frontier.afterRequests": 25 → 20` (it is currently **25**, not 50 — neon-verified); update `$comment`: "Optional paid tier … fires on 20 strong-model answers in one turn, or on symptom guards when the strong model is stuck (identical failed calls / loopGate 'looping' verdict), or a deliberate max selection; capped per month. Code default (`auto-router.ts:261`) stays 50 — absent-config marathon backstop, strong-scoped like the rest."
- [ ] Live `~/.pi/agent/auto-router.json`: `frontier.afterRequests: 25 → 20` (strong-scoped 20; do NOT set 0 — auto-escalation for hard work is the user's requirement).
- [ ] `doc/design.md`: update the `frontier.afterRequests` sentence (~`:127`) to 20 and strong-scoped semantics; add the three sticky carve-out clauses to "Session stickiness"; document that loopGate/identical-error may target `strong → frontier` in "Loop gate" and that both counts are scoped to the strong segment when the sticky is strong; fix any other `25`/`50` literals found via `grep -n "afterRequests" doc/design.md`. Check `doc/design.md`'s embedded TS block matches the source byte-for-byte (`npm run check:doc`).
- [ ] **Full doc sweep** (user requirement): `grep -rn "afterRequests \|frontier" README.md doc/*.md` — update every mention of frontier reachability/semantics to strong-scoped 20: `README.md` (~`:45-46`), `doc/configuration.md` (`:23-26,50` — including the code-default=50 note), `doc/cost-tier.md` (the "Two rules reach it" list — now three rungs: symptoms, 20 strong answers, max), `doc/classifier-review.md` (`:38-39` "reached only by max, by the backstop, and by the ungated rescue" → add symptom guards), and any other hit. `doc/design.md` must gain the manual-`max` nuance: "max pins the turn; a later non-max turn may route away". Keep `doc/council-frontier-escalation-memo.md` as historical record.

### Task 6: tests in `bench/test-classifyTurn.mjs`

**Files:** Modify `bench/test-classifyTurn.mjs`

- [ ] Fix existing frontier-count/budget tests that rely on the untagged `turnMessages` helper (`:319-440`, ~13 tests) — tag assistant messages with full `{ provider, model }` shape matching the new counter. Also `:683-685` (strong-sticky skips loopGate): that fixture has **no frontier configured**, so with the new rule the gate is skipped on strong turns for lack of budget/tier — assert 0 classifier calls still holds, then add the frontier-configured variant below.
- [ ] Extend `turnMessages(answers, modelPerAnswer?)` — when `modelPerAnswer` is omitted keep today's shape (untagged assistant messages must NOT count as strong); otherwise tag assistant messages with the given model id (`Array(7).fill({ provider: "testprov", model: "strong-m" })` preceded by N workhorse answers). Emit the runtime shape (`provider` + bare `model`), not a pre-joined string.
- [ ] New cases (existing `route()`/`routeVia`/`loopGateExt`/`identExt` helpers):
  - **Incident replay (the regression test):** 18 workhorse answers + 7 strong answers, total 25 ≥ 20, strong 7 < 20 → stays strong. Assert routed = strong-m.
  - **Post-hop no-bounce:** workhorse twice-identical-failed bash → hop to strong → next continuation on strong with one success → stays strong (no 0 ms frontier). Also: strong continuation immediately after the hop, before any strong work, with workhorse-era identical failures in the window → stays strong (segment scoping).
  - count rung: 25 workhorse answers + 0 strong → stays sticky (no frontier, no strong hop from the frontier rung; existing strong rung unaffected).
  - count rung: 19 strong answers → no fire; 20 strong answers → frontier (`frontier` configured, budget available).
  - count rung with monthly cap exhausted → strong (existing behavior, now on strong-scoped count).
  - identical-error: strong-sticky turn, 2 identical failed bash calls → frontier (logged `identical_error_escalation` with `routed: testprov/frontier-m`); cap exhausted → stays strong, no identical event routed to frontier.
  - identical-error: non-strong sticky unchanged (→ strong).
  - loopGate: strong-sticky turn with loopBody answering `looping` → frontier; `progressing` → stays strong (existing test at `:683-685` asserted strong-sticky *skips* the gate with 0 classifier calls — rewrite: it now runs and returns progressing); cooldown bookkeeping unchanged; classifier down (pLooping null) → stays strong, fail-open.
  - loopGate on strong + cap exhausted → stays strong.
  - sticky carve-out: fresh turn with `state.model === frontier`, pPivot=0.01 → NOT kept (routes by verdict); pivot question not sent (`current.sent.questions.pivot` undefined); steering with frontier state → does not re-route to frontier (routes to classifier path result).
- [ ] `:319-440` frontier tests updated and green; `:683-685` semantics asserted for both frontier-configured and unconfigured `loopGateExt`.
- [ ] Run `node bench/test-classifyTurn.mjs` — all green.

### Task 7: verify

- [ ] `npm test` **and** `npm run typecheck` **and** `npm run check:doc` green (`check-doc-sync.py` requires `doc/design.md`'s embedded TS block to match `extensions/auto-router.ts` byte-for-byte — edit the embedded block with the source).
- [ ] `git diff --stat` shows only: `extensions/auto-router.ts`, `bench/test-classifyTurn.mjs`, `config.example.json`, `doc/design.md` (+ this repo does not commit unless asked — ask before committing).
- [ ] Confirm live config loads: `grep -A5 '"frontier"' ~/.pi/agent/auto-router.json` shows 20. Do **not** restart the running session; the change applies next session.

**Self-review checklist:** spec coverage = user's two asks (deep-code auto-escalation kept, CI-polling excluded) + neon's corrections (steering bypass, pivot-ask guard) + memo minimal set ((a) partially — no clamp/warning, count now 20 strong-scoped; (c) fully). Cut refused from council: flat-50 dead-letter, clamp, poll exclusion. Known risk: a 50-answer slow deep turn with zero errors and zero looping verdicts on strong escalates nothing until 20 strong answers — intended. `thought_signature` 400 unaffected; one occurrence in history; tracked separately.

### Task 8: fix `struggleRepeats` bare-model comparison (pre-existing prod bug)

**Files:** Modify `extensions/auto-router.ts` (`struggleRepeats`, ~`:722-747`), `bench/test-classifyTurn.mjs`

- [ ] The assistant-side `message.model` at route time is **bare** (no provider prefix), so `message.model !== CONFIG!.models.auditor` never excludes the auditor and `turn` keys are bare ids — the returned `model` never equals `CONFIG.models.strong` at the call site's full-id comparison (`struggle.model === model`), so session struggle memory has never fired in production.
- [ ] Fix with `fullModelId()` from Task 1 (it must exist first — run Task 1's helper before this task; it is already in the same file): `const full = fullModelId(message)`, skip when `full === undefined` or `full === CONFIG!.models.auditor`, key the map on `full`.
- [ ] Test: a session with two prior turns each ≥ `escalateAfterRequests` answers on `testprov/workhorse-m` (full `{ provider, model }` fixtures), then a fresh workhorse verdict → starts on strong (struggle memory fires). Invert one fixture to an auditor model → does NOT fire.
