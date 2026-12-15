# Classifier latency in pi's footer status

**Feasibility: confirmed by two independent model reviews** (gemini-4-neon and
DeepSeek-V4.1-Flash), both verified against pi 1.10.0 sources.

- `setStatus(key, text|undefined)` writes into a keyed Map
  (`dist/core/footer-data-provider.js`); `undefined` deletes.
- The built-in footer renders extension statuses on a new line after the
  pwd/stats lines, sorted by key, space-joined. Existing entries (branch,
  node, timers) are untouched. Same key overwrites.
- Immediate `ui.requestRender()`, so "classifying…" paints while the await is
  in flight.
- In RPC mode it emits a `setStatus` protocol event, not a rendered footer.
  Print mode uses a no-op UI context. TUI is the target.
- route() ctx is ExtensionContext: `ui: ExtensionUIContext`, `hasUI: boolean`.
- Caveat: a custom `setFooter` extension that ignores
  `footerData.getExtensionStatuses()` would not show it.

## Design (extensions/auto-router.ts, ~10 lines)

Fresh-turn path only (the branch that calls classifyTurn):

1. Before the call: `ctx.ui?.setStatus?.("auto-router", "classifying…")` —
   optional-chained; bench ctx is a bare `{ modelRegistry }`, and hasUI is
   true in RPC too (fine).
2. After: set one of three texts (always overwritten each fresh turn — no
   staleness across fresh turns):
   - verdict: `classify ${latencyMs < 1000 ? `${latencyMs}ms` : `${(latencyMs / 1000).toFixed(1)}s`}`
     (optionally ` → ${shortModel}`)
   - classifier unavailable (verdict null, latencyMs != null):
     `classify unavailable (${latencyMs}ms)`
   - image-only/no prompt (latencyMs null): `classify skipped (no prompt)`
3. Manual `max`/`xhigh` early return: `setStatus("auto-router", "max (no classify)")`
   so the footer never lies about a bypass turn.
4. Continuation / steering / compaction paths: untouched (leave last fresh
   value; loopGate status is out of scope — possibly a follow-up).
5. No RouterState change; state stays in-memory.

## Tests (bench/test-classifyTurn.mjs)

- Existing bare-`{ modelRegistry }` ctx keeps passing (guard works).
- Add one test with a fake `ui.setStatus` recording calls: assert it is
  called with "classifying…" then the final text on a fresh turn, and not
  called on a continuation.

## Out of scope / non-goals

- loopGate "loop-check…" status (different latency story; follow-up if wanted).
- Custom footer integration (doc note only).
- Clearing semantics: no auto-clear; each fresh turn overwrites.

## Open decision for user

- Show `→ <model>` next to the latency, or bare latency? (Adds width; recommended: bare.)
