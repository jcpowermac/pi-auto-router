# Narrow the `high` thinking-level bypass

**For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** `:high` stops short-circuiting to the strong model. The classifier runs and research/audit verdicts still win; absent those, `:high` lands on strong. `:max`/`:xhigh` keep the current full bypass.

**Architecture:** Three touch points in `extensions/auto-router.ts`: the header doc comment, the `stickySession` pivot guard (~line 601-608), and the fresh-turn routing block (~line 959-978) with the classifier fallback chain (~line 987-1004) and BY_LEVEL (~line 822). Tests live in `bench/test-classifyTurn.mjs`. Docs: `README.md`, `doc/design.md`, `doc/classifier-review.md` (note the review doc records the bypass as a deliberate latency fix — update it to reflect the narrower rule, don't delete the history).

**Tech Stack:** Plain TS extension, node test runner via `node bench/test-classifyTurn.mjs` (check `package.json` scripts).

**Known tradeoff (state in docs):** `:high` turns pay classifier latency again (0.5–3 s warm). The 2026-12-14 audit found 74% of classifier calls were `escalated: true`; after this change only `:max`/`:xhigh` short-circuit, so call volume rises. Acceptable per user decision 2026-12-15.

---

### Task 1: Route logic in `extensions/auto-router.ts`

**Files:** Modify `extensions/auto-router.ts`

- [ ] Split the `escalated` boolean: `escalatedMax = ["max", "xhigh"].includes(level)`, `escalatedHigh = level === "high"`. Keep one `escalated = escalatedMax || escalatedHigh` for logging if convenient, but two named booleans for logic.
- [ ] Fresh-turn block (~line 961): replace `if (escalated && !CONFIG.tags)` short-circuit with `if (escalatedMax && !CONFIG.tags)`. In the log line use note `` `manual ${request.thinkingLevel} escalation` ``.
- [ ] `complex = verdict.pComplex >= CONFIG.threshold || escalatedMax` (NOT escalatedHigh).
- [ ] judgment/research gates unchanged (`!complex`).
- [ ] Final fallback: `model = ... : complex ? strong : (escalatedHigh ? CONFIG.models.strong : workhorse)` — i.e. `:high` defaults to strong when neither research nor audit fires, but loses to... nothing: it only sets the default branch, `complex`/`judgment`/`research` all win as today.
- [ ] stickySession pivot guard (line ~605): keep `high` excluded from the pivot question (no sticky-keep at `high`). Change nothing.
- [ ] sticky-keep guard (~line 1012): unchanged (complex still requires workhorse... verify it uses `verdict.pComplex >= CONFIG.threshold`, unaffected by the boolean split).
- [ ] Classifier fallback path (verdict === null): `BY_LEVEL` already maps high→strong. Unchanged.
- [ ] Update header comment (~lines 17-25): `max`/`xhigh` skip the classifier (unless tags); `high` classifies and defaults to strong unless research/audit/complex fires; guardrail tags force... with tags, `complex = ... || escalatedMax`, so `:high` + tags → judgment/research can win, everything else → strong. Note that.
- [ ] Run `node bench/test-classifyTurn.mjs`; expect failures in the two `:high` short-circuit tests (next task fixes them).

### Task 2: Tests in `bench/test-classifyTurn.mjs`

**Files:** Modify `bench/test-classifyTurn.mjs`

- [ ] Line ~749 ("an escalated level ignores stickySession"): change `"high"` → `"max"` in the `stickyRequest(...)` call. Comment update.
- [ ] Line ~846 ("an escalated level omits pPivot and stickyKept", `stickyRequest(..., "high")`): change `"high"` → `"max"`.
- [ ] Add new `:high` cases (fresh turns, no stickySession block — see `route()` helper and `scenarios`):
  - `:high` + plain/standard verdict → strong, no workhorse (expect `current.calls === 1`).
  - `:high` + research verdict (`pResearch >= threshold`, `pComplex` low) → researcher.
  - `:high` + judgment verdict (auditor configured) → auditor.
  - `:high` + complex verdict → strong (trivially true, guards regression).
  - `:high` + stickySession state on workhorse → does NOT keep workhorse (stays strong); no pivot answer requested? (Guard at line 605 excludes high from pivot; assert `stickyKept` undefined or true-keep absent.)
  - `:max` + research verdict → strong (short-circuit still wins; `current.calls === 0`).
- [ ] Run the suite; all green.

### Task 3: Docs

**Files:** Modify `README.md`, `doc/design.md`, `doc/classifier-review.md`

- [ ] `README.md` line ~19-21 and ~159 and ~248 and ~277: high no longer "wins over everything"; it classifies, defaults to strong; max/xhigh bypass. `thinkingLevels` list unchanged.
- [ ] `doc/design.md` lines ~27-38, ~217, ~282-287, ~363, ~682: same updates; mermaid node text and the `:high` skip arrow now apply to `max`/`xhigh` only. Keep historical audit section intact but add a dated note (2026-12-15) recording the narrower rule and the tradeoff.
- [ ] `doc/classifier-review.md` lines ~5-11, ~25, ~82-91: add a short dated addendum that `:high` now classifies (default strong, research/audit still reachable); keep original text as history.
- [ ] `grep -n "high/max/xhigh" README.md doc/*.md` — every remaining hit must describe only max/xhigh as full bypass.

### Task 4: Verify

- [ ] `node bench/test-classifyTurn.mjs` green.
- [ ] `pi --list-models auto` still works (extension loads).
- [ ] Self-review the diff against this plan before reporting.

**Self-review checklist (plan author ran):** spec coverage = user's four asks (high classifies, max/xhigh unchanged, docs, tests); no placeholders; type names consistent (`escalatedMax`/`escalatedHigh`); open questions from gemini review (A: no sticky-keep at high → Task 2 covers; C: keep CONFIG.threshold, no margin → Task 1).
