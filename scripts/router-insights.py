#!/usr/bin/env python3
"""Report what the router actually did, and what those turns cost.

Reads the router's decision log (`~/.pi/agent/auto-router.jsonl`) and, when a
`sessionId` is present, joins it to Pi's own session records
(`~/.pi/agent/sessions/<project>/<timestamp>_<id>.jsonl`) for token and cache usage:

1. Routing       — fresh turns, shares by routed model and source, the
                   `:max`/`:xhigh` short-circuits (classifier calls saved), and
                   the pComplex/pResearch/pJudgment spreads plus the
                   borderline band (0.4 <= p < 0.6) that argues for
                   re-benchmarking the classifier.
2. Stickiness    — follow-up turns. The pivot question was asked, keep rate,
                   and pPivot spread split by kept vs. pivoted.
3. Loop gate     — deterministic rung escalations, identical-error triggers by
                   tool name, and every loop_check with its decision,
                   pLooping and classifier latency (goal: gate thresholds that
                   cost the fewest classifier calls per loop caught).
4. Cache & joins — direct classifier calls (event "classify"), and the
                   prompt-cache hit ratio (cacheRead / (input + cacheRead +
                   cacheWrite)) of routed sessions, with mid-turn bail-outs.

Every read is tolerant: malformed JSONL lines and missing files are skipped
rather than fatal. Legacy pre-upgrade log lines (no `sessionId`, `pPivot`,
`event`, or `latencyMs`) are still counted where their fields allow — only the
session join and pivot spreads skip them.

Usage:
    python3 scripts/router-insights.py
    python3 scripts/router-insights.py --log ~/.pi/agent/auto-router.jsonl --json
    python3 scripts/router-insights.py --self-check

Always exits 0 on a report: this is a report, not a gate.
"""
import argparse
import json
import math
import statistics
import tempfile
from pathlib import Path

BORDERLINE = (0.4, 0.6)
# One border-zone turn in four means the threshold sits inside the noise: the
# classifier's probabilities can no longer separate the two routes.
RECALIBRATE_AT = 0.25


def read_entries(path):
    """JSONL records from `path`; malformed lines and missing files yield
    nothing. A hand-edited or pre-upgrade log must never break the report."""
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return []
    entries = []
    for line in text.splitlines():
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(entry, dict):
            entries.append(entry)
    return entries


def rank(values, fraction):
    """Nearest-rank percentile, as in scripts/session-audit.py."""
    ordered = sorted(values)
    return ordered[max(0, math.ceil(fraction * len(ordered)) - 1)]


def spread(values):
    if not values:
        return {"median": 0, "p90": 0, "max": 0, "samples": 0}
    return {"median": statistics.median(values), "p90": rank(values, 0.9), "max": max(values), "samples": len(values)}


def prob_stats(values):
    inside = sum(1 for value in values if BORDERLINE[0] <= value < BORDERLINE[1])
    return {**spread(values), "borderline": round(inside / len(values), 4) if values else 0}


def numeric(entry, key):
    """The entry's value for `key` when it is a real number (not a bool, not a
    missing or null field a legacy line never wrote, and not a non-finite
    `NaN`/`Infinity` a hand-edited log can carry — those poison percentiles)."""
    value = entry.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) else None


def counts(entries, key):
    """`{value: {count, share}}`, most frequent first."""
    tally = {}
    for entry in entries:
        name = entry.get(key)
        name = name if isinstance(name, str) else "unknown"
        tally[name] = tally.get(name, 0) + 1
    total = sum(tally.values())
    ranked = sorted(tally.items(), key=lambda item: (-item[1], item[0]))
    return {name: {"count": n, "share": round(n / total, 4)} for name, n in ranked}


def is_routing(entry):
    """A routing decision: `loop_check` and `classify` carry no `routed`, and
    `identical_error_escalation` is counted as its own event, not a route."""
    return isinstance(entry.get("routed"), str) and "event" not in entry


def is_fresh(entry):
    """A new user message. Mid-turn steering reuses also log reason `user` and
    `source: "state"`, so only a state line without a `pComplex` is fresh: a
    `:max`/`:xhigh` short-circuit that never asked the classifier. A state line
    carrying a `pComplex` reuses the turn's stored verdict, so counting it would
    inflate fresh turns, routes and probability samples with a duplicate."""
    return (
        is_routing(entry)
        and entry.get("reason") == "user"
        and not (entry.get("source") == "state" and "pComplex" in entry)
    )


def routing_report(entries):
    fresh = [entry for entry in entries if is_fresh(entry)]
    probs = {
        key: prob_stats([value for entry in fresh if (value := numeric(entry, key)) is not None])
        for key in ("pComplex", "pResearch", "pJudgment")
    }
    return {
        "freshTurns": len(fresh),
        "byModel": counts(fresh, "routed"),
        "bySource": counts(fresh, "source"),
        "shortCircuits": sum(1 for entry in fresh if entry.get("source") == "state" and "pComplex" not in entry),
        "probs": probs,
        "recalibrate": any(stats["borderline"] >= RECALIBRATE_AT for stats in probs.values()),
    }


def stickiness_report(entries):
    """Follow-ups where the classifier asked the pivot question. Pre-upgrade
    lines logged no `stickyKept`, so a keep is inferred from the note it did
    write — the alternative is pretending those turns were never eligible."""
    kept_pivots, pivoted_pivots, eligible, keeps = [], [], 0, 0
    for entry in entries:
        if not is_fresh(entry):
            continue
        flag, note = entry.get("stickyKept"), entry.get("note")
        if isinstance(flag, bool):
            kept = flag
        elif isinstance(note, str) and "stickySession kept model" in note:
            kept = True
        else:
            continue
        eligible += 1
        if kept:
            keeps += 1
        pivot = numeric(entry, "pPivot")
        if pivot is not None:
            (kept_pivots if kept else pivoted_pivots).append(pivot)
    return {
        "eligible": eligible,
        "kept": keeps,
        "keepRate": round(keeps / eligible, 4) if eligible else 0,
        "pPivot": {"kept": spread(kept_pivots), "pivoted": spread(pivoted_pivots)},
    }


def loop_report(entries):
    checks = [entry for entry in entries if entry.get("event") == "loop_check"]
    identical = [entry for entry in entries if entry.get("event") == "identical_error_escalation"]
    rungs = [
        entry for entry in entries
        if is_routing(entry) and entry.get("reason") != "user" and entry.get("source") == "state"
        and str(entry.get("note", "")).startswith("turn hit")
    ]
    return {
        "deterministicRungs": len(rungs),
        "identicalErrorEscalations": {"total": len(identical), "byTool": counts(identical, "toolName")},
        "checks": {
            "total": len(checks),
            "byDecision": counts(checks, "decision"),
            "pLooping": spread([value for entry in checks if (value := numeric(entry, "pLooping")) is not None]),
            "latencyMs": spread([value for entry in checks if (value := numeric(entry, "latencyMs")) is not None]),
        },
    }


def classifier_report(entries):
    calls = [entry for entry in entries if entry.get("event") == "classify"]
    return {
        "calls": len(calls),
        "byStopReason": counts(calls, "stopReason"),
        "latencyMs": spread([value for entry in calls if (value := numeric(entry, "latencyMs")) is not None]),
    }


def session_usage(path):
    """Token totals from assistant `usage` blocks, plus a mid-turn model
    switch count — a switch while the last answer did not stop is a human
    bail-out, as in scripts/session-audit.py."""
    totals = {"input": 0, "cacheRead": 0, "cacheWrite": 0}
    bailouts, finished = 0, True
    for record in read_entries(path):
        kind, message = record.get("type"), record.get("message")
        if kind == "message" and isinstance(message, dict):
            if message.get("role") == "user":
                finished = False
            elif message.get("role") == "assistant":
                usage = message.get("usage")
                if isinstance(usage, dict):
                    for field in totals:
                        value = usage.get(field)
                        totals[field] += value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else 0
                finished = message.get("stopReason") == "stop"
        elif kind == "model_change" and not finished:
            bailouts += 1
    return totals, bailouts


def session_index(sessions_root):
    """Pi names a session file `<project>/<timestamp>_<session-id>.jsonl`, so
    the id is the last underscore-separated part of the stem. One directory
    walk keys every id; a per-id glob would re-walk the tree each time.
    Subagent run sessions at depth 4 are not indexed."""
    index = {}
    for path in sessions_root.glob("*/*.jsonl"):
        if path.stem.endswith("_transcript"):
            continue
        index.setdefault(path.stem.rsplit("_", 1)[-1], path)
    return index


def sessions_report(entries, sessions_root):
    routed = sorted({entry["sessionId"] for entry in entries if is_routing(entry) and isinstance(entry.get("sessionId"), str)})
    on_disk = session_index(sessions_root)
    totals = {"input": 0, "cacheRead": 0, "cacheWrite": 0}
    matched = missing = bailouts = 0
    for session in routed:
        path = on_disk.get(session)
        if path is None:
            missing += 1
            continue
        matched += 1
        session_totals, session_bailouts = session_usage(path)
        bailouts += session_bailouts
        for field in totals:
            totals[field] += session_totals[field]
    cacheable = totals["input"] + totals["cacheRead"] + totals["cacheWrite"]
    return {
        "sessionIds": len(routed),
        "matched": matched,
        "missing": missing,
        "bailouts": bailouts,
        "usage": totals,
        "cacheHitRatio": round(totals["cacheRead"] / cacheable, 4) if cacheable else 0,
    }


def analyse(entries, sessions_root):
    return {
        "routing": routing_report(entries),
        "stickiness": stickiness_report(entries),
        "loopGate": loop_report(entries),
        "classifier": classifier_report(entries),
        "sessions": sessions_report(entries, sessions_root),
    }


def format_counts(tally):
    return "  ".join(f"{name} {stats['count']} ({stats['share']:.1%})" for name, stats in tally.items()) or "none"


def render(report):
    routing, sticky, loop = report["routing"], report["stickiness"], report["loopGate"]
    classifier, sessions = report["classifier"], report["sessions"]
    lines = [f"log: {report.get('log', '')}  sessions: {report.get('sessionsDir', '')}", ""]
    lines.append(f"routing ({routing['freshTurns']} fresh turns)")
    lines.append(f"  routed:   {format_counts(routing['byModel'])}")
    lines.append(f"  source:   {format_counts(routing['bySource'])}")
    lines.append(f"  :max/:xhigh short-circuits: {routing['shortCircuits']} (classifier calls saved)")
    for key, stats in routing["probs"].items():
        lines.append(f"  {key}: median {stats['median']:g}  p90 {stats['p90']:g}  borderline {stats['borderline']:.1%} of {stats['samples']}")
    if routing["recalibrate"]:
        lines.append(f"  ! {RECALIBRATE_AT:.0%}+ of a verdict lands in 0.4-0.6: re-benchmark the classifier")
    lines.append(f"stickiness ({sticky['eligible']} eligible follow-ups, kept {sticky['kept']}, {sticky['keepRate']:.1%})")
    lines.append(f"  pPivot kept: {sticky['pPivot']['kept']}")
    lines.append(f"  pPivot pivoted: {sticky['pPivot']['pivoted']}")
    lines.append(f"loop gate ({loop['deterministicRungs']} deterministic rungs, {loop['identicalErrorEscalations']['total']} identical-error escalations)")
    lines.append(f"  identical errors by tool: {format_counts(loop['identicalErrorEscalations']['byTool'])}")
    lines.append(f"  loop_check decisions: {format_counts(loop['checks']['byDecision'])}")
    lines.append(f"  loop_check pLooping: {loop['checks']['pLooping']}")
    lines.append(f"  loop_check latencyMs: {loop['checks']['latencyMs']}")
    lines.append(f"classifier ({classifier['calls']} direct calls, latencyMs {classifier['latencyMs']})")
    lines.append(f"  stop reasons: {format_counts(classifier['byStopReason'])}")
    lines.append(f"  prompt-cache hit ratio: {sessions['cacheHitRatio']:.1%} over {sessions['matched']} routed sessions")
    lines.append(f"  usage: {sessions['usage']}")
    lines.append(f"  mid-turn bail-outs: {sessions['bailouts']}  ({sessions['missing']} session ids not on disk)")
    return "\n".join(lines)


LOG_LINES = [
    # Legacy pre-upgrade lines: no sessionId, event, pPivot or latencyMs.
    '{"ts":"2026-12-01T00:00:00.000Z","reason":"user","source":"classifier","routed":"prov/workhorse","escalated":false,"pComplex":0.1,"pResearch":0.2,"pJudgment":0.3,"promptChars":10}',
    '{"ts":"2026-12-01T00:01:00.000Z","reason":"user","source":"classifier","routed":"prov/workhorse","escalated":false,"pComplex":0.45,"pResearch":0.55,"pJudgment":0.5,"promptChars":20}',
    '{"ts":"2026-12-01T00:02:00.000Z","reason":"user","source":"classifier","routed":"prov/workhorse","escalated":false,"pComplex":0.5,"pResearch":0.1,"pJudgment":0.05,"promptChars":30}',
    # Fresh turns with the upgrade: sessionId, pPivot/stickyKept, latencyMs.
    '{"ts":"2026-12-02T00:00:00.000Z","sessionId":"s1","reason":"user","source":"classifier","routed":"prov/strong","escalated":false,"pComplex":0.8,"pResearch":0.1,"pJudgment":0.05,"promptChars":40,"pPivot":0.9,"stickyKept":false,"latencyMs":120}',
    '{"ts":"2026-12-02T00:01:00.000Z","sessionId":"s1","reason":"user","source":"classifier","routed":"prov/workhorse","escalated":false,"pComplex":0.05,"pResearch":0.05,"pJudgment":0.02,"promptChars":40,"pPivot":0.05,"stickyKept":true,"latencyMs":90}',
    '{"ts":"2026-12-02T00:02:00.000Z","sessionId":"s1","reason":"user","source":"fallback","routed":"prov/workhorse","escalated":false,"pComplex":null,"pResearch":null,"pJudgment":null,"promptChars":5}',
    # :max / :xhigh short-circuits — the classifier was never asked.
    '{"ts":"2026-12-02T00:03:00.000Z","sessionId":"s1","reason":"user","source":"state","routed":"prov/strong","escalated":true,"promptChars":8,"note":"manual high escalation"}',
    '{"ts":"2026-12-02T00:04:00.000Z","sessionId":"s1","reason":"user","source":"state","routed":"prov/frontier","note":"manual frontier escalation"}',
    # Mid-turn steering reuses the turn's stored verdict: source state, pComplex present.
    '{"ts":"2026-12-02T00:05:00.000Z","sessionId":"s1","reason":"user","source":"state","routed":"prov/strong","pComplex":0.8,"pResearch":0.1,"pJudgment":0.05}',
    '{"ts":"2026-12-02T00:05:30.000Z","sessionId":"s1","reason":"user","source":"state","routed":"prov/frontier","pComplex":0.2}',
    # Non-finite verdicts a hand-edited or buggy line can carry.
    '{"ts":"2026-12-02T00:06:00.000Z","sessionId":"s1","reason":"user","source":"classifier","routed":"prov/workhorse","pComplex":NaN,"pResearch":Infinity,"pJudgment":-Infinity}',
    # Continuation turns: deterministic rung, then the loopGate escalation.
    '{"ts":"2026-12-03T00:00:00.000Z","sessionId":"s1","reason":"continuation","source":"state","routed":"prov/strong","answers":12,"toolErrors":0,"note":"turn hit 12 requests on prov/workhorse; escalating to prov/strong (threshold 10)"}',
    '{"ts":"2026-12-03T00:01:00.000Z","sessionId":"s1","reason":"continuation","source":"state","routed":"prov/strong","answers":9,"toolErrors":2,"note":"loopGate escalated (pLooping=0.9)"}',
    '{"ts":"2026-12-03T00:02:00.000Z","sessionId":"s1","reason":"continuation","source":"state","routed":"prov/strong","event":"identical_error_escalation","toolName":"bash","repeatCount":2,"answers":4,"toolErrors":2,"note":"2 identical failed bash calls"}',
    '{"ts":"2026-12-03T00:03:00.000Z","sessionId":"s2","reason":"continuation","source":"state","routed":"prov/strong","event":"identical_error_escalation","toolName":"bash","repeatCount":3,"answers":5,"toolErrors":3,"note":"3 identical failed bash calls"}',
    '{"ts":"2026-12-03T00:04:00.000Z","sessionId":"s1","reason":"continuation","source":"state","routed":"prov/strong","event":"identical_error_escalation","toolName":"edit","repeatCount":2,"answers":6,"toolErrors":2,"note":"2 identical failed edit calls"}',
    # Every loopGate check logs, keep and error included.
    '{"ts":"2026-12-03T00:05:00.000Z","sessionId":"s1","event":"loop_check","stickyModel":"prov/workhorse","decision":"keep","pLooping":0.2,"answers":8,"toolErrors":1,"latencyMs":40}',
    '{"ts":"2026-12-03T00:06:00.000Z","sessionId":"s1","event":"loop_check","stickyModel":"prov/workhorse","decision":"escalate","pLooping":0.9,"answers":9,"toolErrors":2,"latencyMs":60}',
    '{"ts":"2026-12-03T00:07:00.000Z","sessionId":"s1","event":"loop_check","stickyModel":"prov/workhorse","decision":"error","pLooping":null,"answers":10,"toolErrors":3,"latencyMs":200}',
    # Direct classifier calls.
    '{"ts":"2026-12-03T00:08:00.000Z","sessionId":"s1","event":"classify","provider":"prov","model":"classifier","questionCount":4,"stopReason":"stop","latencyMs":300}',
    '{"ts":"2026-12-03T00:09:00.000Z","sessionId":"s1","event":"classify","provider":"prov","model":"classifier","questionCount":4,"stopReason":"length","latencyMs":500}',
    # Junk a hand-edited log carries.
    '{"ts":"2026-12-03T00:10:00.000Z"',
    "not json at all",
    "[1, 2, 3]",
]

SESSION_LINES = [
    '{"type":"session","version":3,"id":"s1","timestamp":"2026-12-02T00:00:00.000Z","cwd":"/tmp/proj"}',
    # A model switch before the first turn is a prompt-time choice, not a bail-out.
    '{"type":"model_change","id":"a","parentId":null,"provider":"prov","modelId":"workhorse"}',
    '{"type":"message","message":{"role":"user","content":"first"}}',
    '{"type":"message","message":{"role":"assistant","model":"prov/workhorse","usage":{"input":1000,"output":10,"cacheRead":0,"cacheWrite":2000},"stopReason":"toolUse"}}',
    # Unfinished turn + model switch: a human bail-out.
    '{"type":"model_change","id":"b","parentId":"a","provider":"prov","modelId":"strong"}',
    '{"type":"message","message":{"role":"assistant","model":"prov/strong","usage":{"input":500,"output":5,"cacheRead":3000,"cacheWrite":0},"stopReason":"stop"}}',
    "{broken",
]


def self_check():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        log_path = root / "auto-router.jsonl"
        log_path.write_text("\n".join(LOG_LINES) + "\n")
        sessions_root = root / "sessions"
        project = sessions_root / "proj"
        project.mkdir(parents=True)
        (project / "2026-12-02T00-00-00-000Z_s1.jsonl").write_text("\n".join(SESSION_LINES) + "\n")

        report = analyse(read_entries(log_path), sessions_root)
        routing = report["routing"]
        assert routing["freshTurns"] == 9, routing
        assert routing["byModel"]["prov/workhorse"] == {"count": 6, "share": 0.6667}, routing["byModel"]
        assert routing["byModel"]["prov/frontier"] == {"count": 1, "share": 0.1111}, routing["byModel"]
        assert routing["bySource"]["classifier"] == {"count": 6, "share": 0.6667}, routing["bySource"]
        assert routing["bySource"]["fallback"] == {"count": 1, "share": 0.1111}, routing["bySource"]
        assert routing["shortCircuits"] == 2, "only the state lines without a verdict saved a classifier call"
        assert routing["probs"]["pComplex"] == {"median": 0.45, "p90": 0.8, "max": 0.8, "samples": 5, "borderline": 0.4}, routing["probs"]["pComplex"]
        assert routing["probs"]["pResearch"]["borderline"] == 0.2, routing["probs"]["pResearch"]
        assert routing["recalibrate"] is True, "a third of pComplex in the border band argues for a re-benchmark"

        # A steering reuse logs reason `user` with `source: "state"` and the
        # turn's stored verdict: it is not a fresh turn, a route or a sample.
        reuse = {"reason": "user", "source": "state", "routed": "prov/frontier", "pComplex": 0.2}
        fresh = {"reason": "user", "source": "classifier", "routed": "prov/workhorse", "pComplex": 0.5}
        assert routing_report([fresh, reuse]) == routing_report([fresh]), "a mid-turn steering reuse is not a fresh turn"
        # NaN and Infinity are not numbers: ignored, never sorted into percentiles.
        poisoned = routing_report([
            {**fresh, "pComplex": 0.8},
            {**fresh, "pComplex": float("nan")},
            {**fresh, "pComplex": float("inf"), "pResearch": float("-inf")},
        ])
        assert poisoned["probs"]["pComplex"] == {"median": 0.8, "p90": 0.8, "max": 0.8, "samples": 1, "borderline": 0}, poisoned["probs"]

        sticky = report["stickiness"]
        assert sticky["eligible"] == 2, sticky
        assert sticky["kept"] == 1 and sticky["keepRate"] == 0.5, sticky
        assert sticky["pPivot"]["kept"] == {"median": 0.05, "p90": 0.05, "max": 0.05, "samples": 1}, sticky["pPivot"]
        assert sticky["pPivot"]["pivoted"]["median"] == 0.9, sticky["pPivot"]
        legacy_keeps = [{"reason": "user", "source": "classifier", "routed": "m", "pComplex": 0.1, "note": "stickySession kept model (pPivot=0.02)"}]
        assert stickiness_report(legacy_keeps)["kept"] == 1, "legacy keep notes are inferred"

        loop = report["loopGate"]
        assert loop["deterministicRungs"] == 1, "the loopGate escalation is counted under checks.byDecision"
        assert loop["identicalErrorEscalations"]["total"] == 3, loop["identicalErrorEscalations"]
        assert loop["identicalErrorEscalations"]["byTool"]["bash"] == {"count": 2, "share": 0.6667}, loop["identicalErrorEscalations"]
        assert loop["checks"]["byDecision"]["error"] == {"count": 1, "share": 0.3333}, loop["checks"]
        assert loop["checks"]["pLooping"]["max"] == 0.9 and loop["checks"]["pLooping"]["samples"] == 2, "a failed check has no pLooping"
        assert loop["checks"]["latencyMs"]["median"] == 60 and loop["checks"]["latencyMs"]["samples"] == 3, "every check measured latency"

        classifier = report["classifier"]
        assert classifier["calls"] == 2, classifier
        assert classifier["byStopReason"]["length"] == {"count": 1, "share": 0.5}, classifier["byStopReason"]
        assert classifier["latencyMs"]["median"] == 400 and classifier["latencyMs"]["p90"] == 500, classifier["latencyMs"]

        sessions = report["sessions"]
        assert sessions["matched"] == 1 and sessions["missing"] == 0, sessions
        orphan = sessions_report([{"reason": "user", "source": "classifier", "routed": "m", "sessionId": "gone"}], sessions_root)
        assert orphan["matched"] == 0 and orphan["missing"] == 1, "a session id with no file on disk is skipped, not fatal"
        stamped = project / "2026-12-02T00-00-00-000Z_s9.jsonl"
        stamped.write_text('{"type":"session","version":3,"id":"s9"}\n')
        assert sessions_report([{"reason": "user", "source": "fallback", "routed": "m", "sessionId": "s9"}], sessions_root)["matched"] == 1, "Pi names session files <timestamp>_<id>.jsonl"
        assert sessions["usage"] == {"input": 1500, "cacheRead": 3000, "cacheWrite": 2000}, sessions["usage"]
        assert sessions["cacheHitRatio"] == 0.4615, sessions["cacheHitRatio"]
        assert sessions["bailouts"] == 1, "only the mid-turn model switch is a bail-out"

        assert analyse(read_entries(root / "missing.jsonl"), sessions_root)["routing"]["freshTurns"] == 0, "a missing log is an empty report"
        assert analyse([], root / "missing-sessions")["sessions"]["matched"] == 0, "a missing sessions dir joins nothing"
        assert "prompt-cache hit ratio" in render(report), "the human report names the cache metric"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--log", default="~/.pi/agent/auto-router.jsonl", help="decision log path (leading ~ expands)")
    parser.add_argument("--sessions", default="~/.pi/agent/sessions", help="Pi sessions directory (leading ~ expands)")
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    parser.add_argument("--self-check", action="store_true", help="run the built-in asserts and exit")
    args = parser.parse_args()

    if args.self_check:
        self_check()
        return

    log_path = Path(args.log).expanduser()
    sessions_root = Path(args.sessions).expanduser()
    report = {"log": str(log_path), "sessionsDir": str(sessions_root), **analyse(read_entries(log_path), sessions_root)}
    print(json.dumps(report, indent=2) if args.json else render(report))


if __name__ == "__main__":
    main()
