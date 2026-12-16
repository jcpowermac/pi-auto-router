# Council memo — router false escalation on the release-repo CI-watch session

**Date:** 2026-12-16
**Question:** should proposed fixes 1–3 ship, and what actually fixes the
incident where the pi-auto-router escalated a CI-monitoring session to the
frontier model?
**Roster:** council-glm (enmaas/rits/zai-org/glm-5-3), council-deepseek
(enmaas/rits/deepseek-ai/DeepSeek-V4.1-Flash-1017), council-muse
(enmaas/rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4), council-inkling
(enmaas/rits/thinkingmachines/Inkling-2-Small). All fresh context, read-only.
**Passes:** 2 (independent reports, then one cross-exam). Pass cap 2.

## Incident recap

Session `01a27fdf-efa8-7368-abad-b9bbb58f0162`
(`~/.pi/agent/sessions/--Users-jcallen-Development-release--/2026-12-16T17-21-52-040Z_...jsonl`),
turn 1 = `resume with .../HANDOFF-vsphere-umlb-test-pr.md` — watch an
OpenShift Prow rehearsal. Of 18 glm-5-3 answers, ~16 were repeated
sleep+curl polls of `finished.json` / step artifacts, 10–15 min apart, plus
1 transient tool error (HTTP 200 with non-JSON body).

Router log (`~/.pi/agent/auto-router.jsonl`):

| Time | Event |
|---|---|
| 17:58 | loop_check answers=12 pLooping=0.53 decision=keep |
| 18:14:34 | loop_check answers=18 pLooping=0.718 decision=escalate → DeepSeek-V4.1-Flash-1017 (free) |
| 18:15:28 | answers=25 → **frontier rung fired** → enmaas/gemini-4-neon |
| 18:15:29 | neon's first call errored (400: missing `thought_signature`), turn died |
| 19:48–20:00 | stickySession pinned neon for 5 follow-ups (pPivot 0.01–0.12) |

All 6 gemini-4-neon routes this month are this session (~$35 est. at
assumedCostPerRequestUsd=5.82; monthly cap $300 ≈ 51 routes).

## Recommendation (unanimous on the core)

The classifier was not the bug. The spend came from the **ladder**:

1. `escalationTarget` evaluates the frontier rung **before** the strong rung
   (`extensions/auto-router.ts:767`).
2. Both `~/.pi/agent/auto-router.json` and `config.example.json` ship
   `frontier.afterRequests: 25 == escalateAfterRequests: 25` (code default is
   50; `extensions/auto-router.ts:261`). With equal thresholds, at 25 answers
   the frontier fires with **no strong-model trial at all** — the strong rung
   at :773 is dead code for that configuration.
3. stickySession has no frontier carve-out (`auto-router.ts:1028`), so the
   (errored, aborted) frontier model is kept on every later fresh turn of the
   same task — including prompts like `"continue"` (8 chars, pComplex 0.098).
4. `frontierRequestsThisMonth` counts routed lines regardless of success, so
   neon's zero-token 400 consumed a monthly $5.82 slot.

The loopGate 0.718 was defensible garbage-in: `recentTurnTrace` feeds only the
last 6 messages, 200 chars each, 2000-char cap, with no timestamps, no tool
arguments, no sleep durations, no result-delta (`auto-router.ts:442-462`). The
classifier cannot distinguish 10-min-apart polls from a tight loop.

## Verdict on the three proposed fixes

1. **Poll exclusion (Fix 1): reject.** Would not have prevented the frontier
   route — finished.json arrived at 18:14:26 and answers 19–25 were real
   failure analysis (gather-extra artifacts, prefix nesting); the 25-rung
   fires on non-poll answers regardless. Detection by shell-command matching
   is brittle both ways, and re-opens the runaway-poller hole that
   `escalateAfterRequests` exists for: a hung CI-watch loop is textually
   identical to healthy polling.
   *Dissent (council-inkling, in cross-exam):* a loopGate-only version —
   exclude unchanged sleep-poll calls from `loopGate.afterRequests` only —
   is the one valuable half, and should land after the ladder fix if
   loopGate false-hops keep appearing in CI-watch sessions.
2. **Trace enrichment (Fix 2): cut, except result-delta.** No timestamps
   exist on messages at route() time (they are added at persist time);
   adding them needs new state bookkeeping or untyped casts. Recalibrating
   pLooping is theater without a labeled corpus — loop_check lines are only
   now accumulating. Result-delta (same vs. changed tool output for the same
   tool) is derivable from the conversation alone and is the one genuinely
   missing signal; treat as a follow-up, not this fix.
3. **Monitoring class (Fix 3): reject.** Fail-open already keeps the sticky
   model on any non-looping verdict (null, outage, sub-threshold). A
   "monitoring" verdict's only additional power would be suppressing
   *deterministic* rungs — inverting the deterministic-guards-first design.

## Converged minimal set

All four advisors accept (c). Three of four accept a load-time clamp; all
reject live-gate spend accounting changes.

- **(c) stickySession carve-out:** a fresh user turn never *keeps* the
  frontier model. One condition at `auto-router.ts:1028`. The code comment
  above struggle memory already says "Free tiers only; the frontier stays out
  of reach" — stickiness is the hole in that sentence.
- **(a) Frontier threshold vs. strong threshold:** set both configs'
  `frontier.afterRequests` back to 50, and prevent silent 25/25-style
  misconfiguration at load time. Two live options:
  - **Clamp** `frontier.afterRequests = max(frontier.afterRequests, escalateAfterRequests + 1)`
    or similar, mirroring the `promoteLongAt` clamp (council-deepseek,
    council-inkling). Predictable, self-healing, but silently mutates user
    config.
  - **Loud warning** at load when `frontier.afterRequests <= escalateAfterRequests`
    (council-glm): "frontier can fire before the strong rung — set frontier.afterRequests > escalateAfterRequests".
    Visible, no magic, but a warned user who ignores it still gets burned.
  - **Reorder** the rungs so the strong rung evaluates first (council-muse):
    fixes it for every config, but changes long-standing rung semantics and
    the doc's "frontier-first" contract.
- **Cut (b)** counter reset on escalation — redundant with a 2× threshold
  gap (25→50), and breaks the stateless recomputed-from-messages invariant.

## Rejected outright

- **Live-gate error-spend accounting** (skip totalTokens=0 / stopReason=error
  routes in `frontierRequestsThisMonth`): nothing logs stopReason or token
  counts at route time; the counter would need a new signal and fails open
  anyway. Optional report-only follow-up: extend `scripts/frontier-spend.py`
  to footnote aborted routes via a session join.
- **Wall-clock trace fields, pLooping recalibration project, monitoring
  verdict, counter reset.**

## Open owner decisions

1. **Config 25 → 50: will it ever fire?** Raising `frontier.afterRequests`
   to 50 makes the frontier reachable only at 50 answers in a single turn.
   Council's position: that is the *intended* semantics — "frontier only via
   demonstrated struggle" — and the session shows 25 was bought to nothing
   (an errored call during a monitoring turn). A frontier that never fires is
   the system working; a frontier that fires on poll-counting is the $35
   leak. If the owner wants the frontier actually used, the honest knob is a
   deliberate `max` selection or `/model`, not a lower count rung. Clamp vs.
   warning vs. reorder (above) still open.
2. Whether to do inkling's narrow loopGate-only poll exclusion later.
3. Whether to file neon's `thought_signature` 400 (cross-provider
   reasoning-format incompatibility on mid-turn switch) upstream / to the
   provider adapter — it occurs after route() returns and is out of scope
   for this extension.
4. `doc/design.md` stickySession section needs the frontier carve-out
   sentence or `scripts/check-doc-sync.py` will flag drift once (c) lands.

## Evidence

- Router log lines enumerated above; `~/.pi/agent/auto-router.jsonl`.
- Session transcript, 18:14–18:15 window: `TOOL-ERR ... Expecting value: line 1 column 1` (18:14:20), `finished.json` non-JSON error (18:14:20), loop_check escalate (18:14:34), neon first-call error (18:15:29.838Z, `usage.totalTokens: 0`).
- `extensions/auto-router.ts:261` (code default 50), `:442-462` (trace), `:657-680` (classifyLoop), `:733-749` (spend counter), `:757-781` (rung order), `:885-960` (loopGate), `:1028-1035` (sticky keep).
- `doc/design.md` "Session stickiness", "Loop gate".

## Confidence and what would change it

High confidence on mechanism (pinned by code + logs). Changes if: a case
appears where frontier-first ties beat strong-first at equal thresholds;
in-memory Message objects at route() time turn out to carry timestamps (would
revive part of Fix 2); or loop_check calibration data accumulates showing
monitoring-turn false-positive escalations remain common after the ladder fix
(would revive inkling's narrow Fix 1).

## Roster, passes, context modes

4 advisors, all `defaultContext: fresh`, read-only, `inheritSkills: false`.
No fallbacks used. Pass 1: independent reports (structured output; council-glm
and council-muse returned partial intermediate text, full reports recovered
from `workflow.value`). Pass 2: one cross-exam round on three disputed claims
(C1 narrow poll exclusion, C2 error-spend accounting, C3 ladder shape). Pass
3 not run; no dispute remained that affects the recommendation.
Artifact paths under
`~/.pi/agent/sessions/--Users-jcallen-Development-pi-auto-router--/subagent-artifacts/`
and `/var/folders/_m/2sklqvcs5v5fn8px6zqt6wpw0000gn/T/pi-subagents-uid-501/async-subagent-runs/{c1595f8f,be758b43}*/`.

---

## Pass 3 — gemini-4-neon review (enmaas/gemini-4-neon, reviewer profile, fresh context)

Verdict: **Adjust.** Corrections and one missed alternative; changes the
mechanism, not the diagnosis.

### Corrections to the above

1. **"25 → 50 will never fire" is the wrong frame — and 25→50 barely helps.**
   At answers=25, `stickyFull` was already `models.strong`
   (`auto-router.jsonl:150`), so `escalationTarget` skips the strong rung and
   council-muse's strong-first reorder **would not have stopped this
   incident**. A `max(afterRequests, escalateAfterRequests + 1)` clamp only
   delays frontier by one answer. Raising the flat count is close to a
   dead-letter knob either way.
2. **`frontier.afterRequests: 0` already exists as "never auto-fire."**
   `:767` disables the rung cleanly; `max` selection stays the deliberate
   knob. If the goal is "never automatic," use 0, not 50.
3. **Strong-scoped frontier counter (missed alternative):** count only
   `models.strong` answers this turn via `message.model` (stateless, like
   `struggleRepeats` at `:722`), e.g. 15–20 strong replies, and/or let
   loopGate/repeatedFailedToolCall gate frontier (both currently skip
   strong at `:894,:920`). Here DeepSeek got only 7 replies before frontier
   fired — raw `answersThisTurn` conflates pre-escalation polls with
   strong-model struggle. This preserves "demonstrated struggle" without
   the poll leak, which a flat 50 does not deliver honestly.
4. **4 sticky follow-ups, not 5.** Log line `19:56:57Z` was steering
   (`source: "state"`, `:963`), not stickySession. Sticky was
   `:153,154,155,158`.
5. **The strong model did run a trial** (loopGate hop to DeepSeek,
   answers 18–24), and `:773` is not dead code — it executes once the
   monthly cap is reached.
6. **`check-doc-sync.py` claim was wrong.** It only byte-checks the `Full
   file` typescript block and 3 strings in bench-router.py; prose drift is
   not detected. Separately, `doc/design.md:127` **already says**
   `frontier.afterRequests: 50` — `config.example.json` drifted from the doc.
7. **`(c)` carve-out has two gaps:** (i) guard `:1028` but the pivot question
   is still asked at `:606-611` and discarded — also skip when
   `state.model === frontier`; (ii) `isSteering` (`:334-348,:963`) bypasses
   `:1028` entirely — an aborted frontier turn with a trailing toolResult
   routes straight back to frontier.
8. **Mid-turn cross-provider 400 breaks auto-frontier at any threshold.**
   Any mid-turn switch to gemini-4-neon dies on request 1 (missing
   `thought_signature`). Until that is fixed, auto-frontier is a
   guaranteed turn-killer; `afterRequests: 0` interim is defensible.

### Neon's recommended order

1. `config.example.json`: `frontier.afterRequests: 50` (matches
   `doc/design.md:127`); `~/.pi/agent/auto-router.json`: `0` until the
   `thought_signature` 400 is fixed (or accept the crash risk knowingly).
2. Frontier stickiness blocked at both `:606-611` and `:1028`.
3. Strong-scoped frontier counter (or loopGate-gated frontier) — the real
   fix for the poll-counting leak; flat count cannot be patched into it.
4. Optional: report-only `frontier-spend.py` footnote for zero-token
   aborted routes.

### Where neon overrides the council

Council's converged set (c + clamp/warning at 25→50) is **insufficient**:
clamp barely delays, warning is ignorable, and neither stops the
post-abort steering path back into frontier. The council's incident
diagnosis stands; its minimal change set does not.
