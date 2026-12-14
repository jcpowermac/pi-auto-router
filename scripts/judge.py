#!/usr/bin/env python3
"""Judge N candidate answers to a task with the local decision model.

For each adjacent pair of answers, asks the classifier two choice questions
(better: a|b|tie, confidence: sure|unsure), prints the per-pair probabilities,
and reports the answer that won the most pairs. A pair won by neither answer
(tie) or judged with low confidence counts for nobody; if no answer wins a
pair confidently, the verdict is a tie.

Reads the endpoint, key, and default model from ~/.pi/agent/auto-router.json
exactly like bench/bench-router.py. Never raises a traceback: every failure
(unreachable classifier, malformed response, unreadable answer file) exits 1
with a message.

Usage:
    python3 scripts/judge.py --task "..." --answer a.txt --answer b.txt
    python3 scripts/judge.py --task "..." --answer a.txt --answer b.txt --answer c.txt
    python3 scripts/judge.py --self-check
"""
import argparse
import http.client
import json
import sys
import urllib.request
from pathlib import Path

CONFIG_PATH = Path.home() / ".pi" / "agent" / "auto-router.json"
try:
    CONFIG = json.loads(CONFIG_PATH.read_text())
except FileNotFoundError:
    sys.exit(f"No config at {CONFIG_PATH}; copy config.example.json there first.")
except json.JSONDecodeError as error:
    sys.exit(f"{CONFIG_PATH} is not valid JSON: {error}")

CLASSIFIER_CFG = CONFIG.get("classifier", {})
URL = CLASSIFIER_CFG.get("url", "http://127.0.0.1:8000/v1/systemone")
KEY = CLASSIFIER_CFG.get("key", "")
DEFAULT_MODEL = CLASSIFIER_CFG.get("model", "OpenJev-Flash-9B-MLX-4bit")
TIMEOUT = 120  # s; absorbs the classifier's one-time cold start, like bench-router.py
CONFIDENT_SURE = 0.5  # a pair judged below this p(sure) counts as a tie


class JudgeError(Exception):
    """Recoverable judge failure; caught at the CLI boundary, exit 1, no traceback."""


def ask(model, task, a, b):
    """One classifier call for a pair; returns ({a, b, tie}, p_sure)."""
    body = json.dumps({
        "model": model,
        "state": {"task": task, "a": a, "b": b},
        "instructions": "You judge which of two candidate answers better completes the task.",
        "questions": {
            "better": {
                "type": "choice",
                "instructions": "Which answer better completes `task`?",
                "criteria": {
                    "a": "Answer `a` completes the task clearly better than answer `b`",
                    "b": "Answer `b` completes the task clearly better than answer `a`",
                    "tie": "The answers are roughly equal, or neither is usable",
                },
            },
            "confidence": {
                "type": "choice",
                "instructions": "How confident are you in the `better` judgement?",
                "criteria": {
                    "sure": "One answer is clearly better",
                    "unsure": "It is close, ambiguous, or neither answer is usable",
                },
            },
        },
    }).encode()
    headers = {"Content-Type": "application/json"}
    if KEY:
        headers["Authorization"] = f"Bearer {KEY}"
    req = urllib.request.Request(URL, data=body, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return parse_body(r.read())
    except http.client.HTTPException as error:
        # A truncated stream (IncompleteRead) comes out of read(), before
        # parse_body can see it; it is not an OSError, so convert it here.
        raise JudgeError(f"truncated classifier stream: {error}")


def parse_body(raw):
    """Decode a /v1/systemone body: a non-JSON 200 (HTML error page, truncated
    stream) becomes JudgeError instead of a JSONDecodeError traceback."""
    try:
        out = json.loads(raw)
    except ValueError as error:
        raise JudgeError(f"malformed classifier body: {error}")
    return parse_probs(out)


def parse_probs(out):
    """Extract ({a, b, tie}, p_sure) from a /v1/systemone response."""
    try:
        better = out["answers"]["better"]["probabilities"]
        confidence = out["answers"]["confidence"]["probabilities"]
        probs = {k: float(better[k]) for k in ("a", "b", "tie")}
        p_sure = float(confidence["sure"])
    except (AttributeError, KeyError, TypeError, ValueError):
        raise JudgeError(f"malformed classifier response: {json.dumps(out)[:200]}")
    return probs, p_sure


def pair_winner(probs, p_sure):
    """0 if answer a wins the pair, 1 if b wins, None for tie/low confidence."""
    if p_sure < CONFIDENT_SURE:
        return None
    if probs["a"] > probs["b"] and probs["a"] > probs["tie"]:
        return 0
    if probs["b"] > probs["a"] and probs["b"] > probs["tie"]:
        return 1
    return None


def judge(task, answers, model, names):
    """Judge adjacent pairs; prints per-pair lines; returns winning index or None."""
    wins = [0] * len(answers)
    for i in range(len(answers) - 1):
        probs, p_sure = ask(model, task, answers[i], answers[i + 1])
        w = pair_winner(probs, p_sure)
        if w is not None:
            wins[i + w] += 1
        result = names[i + w] if w is not None else "tie"
        print(f"pair {i + 1} ({names[i]} vs {names[i + 1]}): "
              f"better a={probs['a']:.2f} b={probs['b']:.2f} tie={probs['tie']:.2f} | "
              f"confidence sure={p_sure:.2f} -> {result}")
    best = max(wins)
    winners = [i for i, w in enumerate(wins) if w == best]
    return None if best == 0 or len(winners) > 1 else winners[0]


def self_check(model):
    """Assertions against the live classifier: a clearly-better answer wins;
    malformed and non-JSON bodies are rejected as JudgeError (the CLI's exit-1 path)."""
    task = "Reply with the number of days in a week, as a single digit."
    answers = ["7", "I have no idea, it depends on the calendar."]
    try:
        winner = judge(task, answers, model, ["the correct answer", "a non-answer"])
    except JudgeError as error:
        return f"self-check failed: {error}"
    except OSError as error:
        return f"self-check failed: classifier unreachable: {error}"
    if winner != 0:
        return f"self-check failed: expected the clearly-better answer to win, got {winner}"
    try:
        parse_probs({"answers": {"better": {"probabilities": {}}}})
    except JudgeError:
        pass
    else:
        return "self-check failed: malformed response accepted without JudgeError"
    # a 200 with a non-JSON body (e.g. an HTML error page) must also become JudgeError
    try:
        parse_body(b"<html>err</html>")
    except JudgeError:
        pass
    else:
        return "self-check failed: non-JSON body accepted without JudgeError"
    print("self-check passed: better answer wins, malformed and non-JSON responses rejected")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", help="the task all answers were produced for")
    parser.add_argument("--answer", action="append", metavar="FILE",
                        help="a candidate answer file; repeat the flag, at least twice")
    parser.add_argument("--model", default=DEFAULT_MODEL,
                        help=f"classifier model id (default: {DEFAULT_MODEL})")
    parser.add_argument("--self-check", action="store_true",
                        help="run the built-in self-check against the live classifier")
    args = parser.parse_args()
    if args.self_check:
        return self_check(args.model)
    if not args.task or not args.answer or len(args.answer) < 2:
        parser.error("--task and at least two --answer files are required")
    answers = []
    for path in args.answer:
        try:
            answers.append(Path(path).read_text())
        except (OSError, UnicodeDecodeError) as error:
            sys.exit(f"judge: cannot read {path}: {error}")
    winner = judge(args.task, answers, args.model, args.answer)
    print(f"verdict: {args.answer[winner] if winner is not None else 'tie'}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except JudgeError as error:
        sys.exit(f"judge: {error}")
    except OSError as error:
        sys.exit(f"judge: classifier unreachable: {error}")
