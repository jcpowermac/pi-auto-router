#!/usr/bin/env python3
"""Calibrate the router's escalation thresholds against real session history.

Four analyses over a Pi sessions directory (`~/.pi/agent/sessions` by default):

1. Turns     — per-user-turn assistant-answer counts in main sessions: median,
               p90, p99, max, and the share of turns reaching each candidate
               threshold (each threshold's false-positive rate).
2. Bail-outs — user turns a human cut short by switching models mid-turn: the
               ground truth for "the model was struggling".
3. Struggle  — sessions with two or more completed long turns on one model:
               the rate at which session struggle memory would fire.
4. Subagents — answer counts per subagent run (review-seat length) and whether
               any run used the routed virtual model.

Session files are JSONL: `{"type":"message","message":{"role","content",
"model?","isError?","toolName?"}}` and `{"type":"model_change","modelId":...}`;
a turn ends at each user message. Malformed lines are skipped, never fatal.

Usage:
    python3 scripts/session-audit.py
    python3 scripts/session-audit.py --thresholds 10,20,50 --json
    python3 scripts/session-audit.py --self-check

Calibration run (2026-12-11, reference machine): 2058 turns / 348 sessions /
118 subagent runs — see doc/design.md.
"""
import argparse
import json
import math
import statistics
import tempfile
from pathlib import Path


def session_records(path):
    with open(path, errors="replace") as handle:
        for line in handle:
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(record, dict):
                yield record


def session_turns(path):
    """One entry per user turn, in file order.

    `answers` maps model id -> assistant answers; `toolErrors` counts failed
    tool results; `bailedOut` marks a model switch while the turn was still
    unfinished — a switch between turns is a prompt-time choice, not a bail-out,
    so only a turn whose last answer did not stop (`stopReason: "stop"`) counts.
    """
    turns = []
    current = None
    for record in session_records(path):
        kind = record.get("type")
        if kind == "message":
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            role = message.get("role")
            if role == "user":
                current = {"answers": {}, "toolErrors": 0, "bailedOut": False, "finished": False}
                turns.append(current)
            elif current is None:
                continue
            elif role == "assistant":
                model = message.get("model") if isinstance(message.get("model"), str) else "unknown"
                current["answers"][model] = current["answers"].get(model, 0) + 1
                current["finished"] = message.get("stopReason") == "stop"
            elif role == "toolResult" and message.get("isError"):
                current["toolErrors"] += 1
        elif kind == "model_change" and current is not None and not current["finished"]:
            current["bailedOut"] = True
    return turns


def answers_in(turn):
    return sum(turn["answers"].values())


def rank(values, fraction):
    """Nearest-rank percentile: the value at 90% is never below 90% of samples."""
    ordered = sorted(values)
    return ordered[max(0, math.ceil(fraction * len(ordered)) - 1)]


def spread(values):
    if not values:
        return {"median": 0, "p90": 0, "p99": 0, "max": 0}
    return {
        "median": statistics.median(values),
        "p90": rank(values, 0.9),
        "p99": rank(values, 0.99),
        "max": max(values),
    }


def main_session_files(root):
    """`<project>/<session>.jsonl` only: per-run sessions nested inside a session
    directory are subagent runs, covered by the fourth analysis."""
    return sorted(path for path in root.glob("*/*.jsonl") if path.is_file())


def is_virtual(model_id):
    return isinstance(model_id, str) and model_id.split(":")[0].endswith("/auto")


def subagent_runs(root):
    """One entry per subagent run: the meta file names the agent and model, the
    transcript counts the answers (review-seat length)."""
    runs = []
    for meta_path in sorted(root.glob("*/subagent-artifacts/*_meta.json")):
        try:
            meta = json.loads(meta_path.read_text(errors="replace"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(meta, dict):
            continue
        transcript = Path(meta.get("transcriptPath") or meta_path.with_name(
            meta_path.name.replace("_meta.json", "_transcript.jsonl")))
        answers = 0
        if transcript.is_file():
            answers = sum(1 for record in session_records(transcript) if record.get("role") == "assistant")
        model = meta.get("model")
        requested = meta.get("requestedModel")
        runs.append({
            "agent": meta.get("agent") or "unknown",
            "model": model,
            "requestedModel": requested,
            "answers": answers,
            "virtual": is_virtual(model) or is_virtual(requested),
        })
    return runs


def analyse(root, thresholds):
    sessions = main_session_files(root)
    all_turns = []
    per_session = []
    for path in sessions:
        turns = session_turns(path)
        all_turns.extend(turns)
        per_session.append(turns)

    answers = [answers_in(turn) for turn in all_turns]
    turns_report = {
        "sessions": len(sessions),
        "turns": len(all_turns),
        "answers": spread(answers),
        "reaching": {
            threshold: {
                "turns": sum(1 for count in answers if count >= threshold),
                "share": round(100.0 * sum(1 for count in answers if count >= threshold) / len(answers), 1) if answers else 0.0,
            }
            for threshold in thresholds
        },
    }

    bailed = [turn for turn in all_turns if turn["bailedOut"]]
    bailed_answers = [answers_in(turn) for turn in bailed]
    bailouts_report = {
        "turns": len(bailed),
        "answers": spread(bailed_answers),
        "toolErrors": {
            "total": sum(turn["toolErrors"] for turn in bailed),
            "median": statistics.median([turn["toolErrors"] for turn in bailed]) if bailed else 0,
        },
    }

    # Session struggle memory: two completed long turns on the same model. The
    # last turn of a session is not complete (no next user message closes it).
    long_threshold = thresholds[0]
    struggle_sessions = 0
    struggle_models = set()
    for turns in per_session:
        long_turns = {}
        for turn in turns[:-1]:
            for model, count in turn["answers"].items():
                if count >= long_threshold:
                    long_turns[model] = long_turns.get(model, 0) + 1
                    struggle_models.add(model)
        if any(count >= 2 for count in long_turns.values()):
            struggle_sessions += 1
    struggle_report = {
        "threshold": long_threshold,
        "sessions": struggle_sessions,
        "sessionsTotal": len(sessions),
        "models": sorted(struggle_models),
    }

    runs = subagent_runs(root)
    by_agent = {}
    for run in runs:
        by_agent.setdefault(run["agent"], []).append(run["answers"])
    subagents_report = {
        "runs": len(runs),
        "answers": spread([run["answers"] for run in runs]),
        "agents": {agent: {"runs": len(counts), "answers": spread(counts)} for agent, counts in sorted(by_agent.items())},
        "virtualModels": sorted({run["model"] for run in runs if run["virtual"]} - {None}),
    }

    return {
        "turns": turns_report,
        "bailouts": bailouts_report,
        "struggle": struggle_report,
        "subagents": subagents_report,
    }


def format_spread(stats):
    return f"median {stats['median']:g}  p90 {stats['p90']}  p99 {stats['p99']}  max {stats['max']}"


def render(report):
    turns = report["turns"]
    lines = [
        "Turns (main sessions)",
        f"  sessions {turns['sessions']}  turns {turns['turns']}  answers/turn: {format_spread(turns['answers'])}",
        "  turns reaching " + "  ".join(
            f">={threshold}: {entry['share']}% ({entry['turns']})" for threshold, entry in turns["reaching"].items()
        ),
        "Bail-outs (mid-turn model switch)",
        f"  turns {report['bailouts']['turns']}  answers: {format_spread(report['bailouts']['answers'])}"
        f"  tool errors: median {report['bailouts']['toolErrors']['median']:g}, total {report['bailouts']['toolErrors']['total']}",
        "Repeat struggle (>= 2 completed long turns on one model)",
        f"  long turn = >={report['struggle']['threshold']} answers  sessions {report['struggle']['sessions']}"
        f" of {report['struggle']['sessionsTotal']}"
        + (f"  models: {', '.join(report['struggle']['models'])}" if report["struggle"]["models"] else ""),
        "Subagent runs (subagent-artifacts)",
        f"  runs {report['subagents']['runs']}  answers/run: {format_spread(report['subagents']['answers'])}",
    ]
    for agent, entry in report["subagents"]["agents"].items():
        lines.append(f"  {agent}: {entry['runs']} runs, answers {format_spread(entry['answers'])}")
    lines.append(
        "  routed virtual model: "
        + (", ".join(report["subagents"]["virtualModels"]) if report["subagents"]["virtualModels"] else "none")
    )
    return "\n".join(lines)


def self_check():
    """Synthetic sessions and subagent runs in a temp dir: every count below is
    hand-computed from the message shapes."""
    root = Path(tempfile.mkdtemp(prefix="session-audit-selfcheck-"))
    project = root / "project"
    artifacts = project / "subagent-artifacts"
    artifacts.mkdir(parents=True)

    def line(kind, **fields):
        return json.dumps({**fields, "type": kind})

    def user(text="go"):
        return line("message", message={"role": "user", "content": text})

    def answer(model, stop="stop"):
        return line("message", message={"role": "assistant", "content": [], "model": model, "stopReason": stop})

    def tool_error(is_error=True):
        return line("message", message={"role": "toolResult", "content": [], "isError": is_error, "toolName": "bash"})

    # a.jsonl: two completed long turns on m1 (>= 2 answers), then a third turn
    # that is still open — session struggle memory fires, and the open turn is
    # neither "completed" nor after a switch.
    (project / "a.jsonl").write_text("\n".join([
        user(), answer("m1"), answer("m1", "stop"),
        user("still wrong"), answer("m1"), answer("m1"),
        user("again"), answer("m1"), answer("m1"),
        "this line is not json",
    ]) + "\n")

    # b.jsonl: a bail-out (toolUse answer, failed tool, mid-turn switch), which
    # also closes the turn; then a prompt-time switch, which is not a bail-out.
    (project / "b.jsonl").write_text("\n".join([
        user(), answer("m2", "toolUse"), tool_error(), line("model_change", provider="p", modelId="m3"), answer("m3"),
        line("model_change", provider="p", modelId="m4"),
        user("next turn"), answer("m4"),
    ]) + "\n")

    # c.jsonl: leftover state, no completed long turns.
    (project / "c.jsonl").write_text(user() + "\n" + answer("m5", "aborted") + "\n")

    transcript = artifacts / "run1_reviewer_transcript.jsonl"
    transcript.write_text("\n".join(
        json.dumps({"recordType": "message", "role": role})
        for role in ("user", "assistant", "toolResult", "assistant", "assistant")
    ) + "\n")
    (artifacts / "run1_reviewer_meta.json").write_text(json.dumps({
        "agent": "reviewer", "model": "prov/review-m",
        "requestedModel": "prov/review-m", "transcriptPath": str(transcript),
    }))
    (artifacts / "run2_worker_meta.json").write_text(json.dumps({
        "agent": "worker", "model": "prov/auto:low",
        "requestedModel": "prov/auto", "transcriptPath": str(artifacts / "missing_transcript.jsonl"),
    }))
    (artifacts / "run3_broken_meta.json").write_text("{not json")

    report = analyse(root, [2, 5])
    assert report["turns"]["sessions"] == 3, report["turns"]["sessions"]
    assert report["turns"]["turns"] == 6, report["turns"]["turns"]
    assert report["turns"]["answers"]["max"] == 2, report["turns"]["answers"]
    assert report["turns"]["reaching"][2]["turns"] == 4, report["turns"]["reaching"]
    assert report["turns"]["reaching"][5]["turns"] == 0, report["turns"]["reaching"]
    assert report["bailouts"]["turns"] == 1, report["bailouts"]
    assert report["bailouts"]["answers"]["max"] == 2, report["bailouts"]["answers"]
    assert report["bailouts"]["toolErrors"]["total"] == 1, report["bailouts"]["toolErrors"]
    assert report["struggle"]["sessions"] == 1, report["struggle"]
    assert report["struggle"]["models"] == ["m1"], report["struggle"]["models"]
    assert report["subagents"]["runs"] == 2, report["subagents"]["runs"]
    assert report["subagents"]["agents"]["reviewer"]["answers"]["max"] == 3, report["subagents"]["agents"]
    assert report["subagents"]["virtualModels"] == ["prov/auto:low"], report["subagents"]["virtualModels"]
    assert "runs 2" in render(report)

    for path in sorted(root.rglob("*"), reverse=True):
        path.unlink() if path.is_file() else path.rmdir()
    root.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--sessions", default="~/.pi/agent/sessions", help="Pi sessions directory (leading ~ expands)")
    parser.add_argument("--thresholds", default="10,20,50", help="comma-separated answer counts to score (default 10,20,50)")
    parser.add_argument("--json", action="store_true", help="machine output")
    parser.add_argument("--self-check", action="store_true", help="run the built-in asserts and exit")
    args = parser.parse_args()

    if args.self_check:
        self_check()
        return

    root = Path(args.sessions).expanduser()
    if not root.is_dir():
        parser.error(f"no sessions directory at {root}")
    thresholds = sorted({int(value) for value in args.thresholds.split(",") if value.strip()})
    if not thresholds:
        parser.error("--thresholds needs at least one count")

    report = analyse(root, thresholds)
    print(json.dumps({"sessions": str(root), **report}, indent=2) if args.json else render(report))


if __name__ == "__main__":
    main()
