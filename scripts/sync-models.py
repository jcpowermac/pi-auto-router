#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Rank live gateway models against BenchLM and OpenRouter, then sync Pi configs.

Discovers available models live through `pi --list-models` (which runs
pi-inference-gateway), matches them against BenchLM overall rankings and
OpenRouter pricing, and proposes updates to:
  - ~/.pi/agent/auto-router.json  (models.* and frontier.*)
  - ~/.pi/agent/settings.json     (subagents.* and modelThinkingLevels)

Defaults to dry-run. Pass --apply to back up and write changed files.

Usage:
    uv run scripts/sync-models.py
    uv run scripts/sync-models.py --apply
    uv run scripts/sync-models.py --self-check
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

BENCHLM_URL = "https://benchlm.ai/md/index.md"
OPENROUTER_URL = "https://openrouter.ai/api/v1/models"
DEFAULT_AUTO_ROUTER = Path("~/.pi/agent/auto-router.json")
DEFAULT_SETTINGS = Path("~/.pi/agent/settings.json")
FRONTIER_TIE_BAND = 1.5
# Turn token profile (millions) calibrated to marathon/frontier turns:
# 1.0M uncached input + 6.0M cache-read + 0.128M output.
TURN_INPUT_M = 1.0
TURN_CACHE_READ_M = 6.0
TURN_OUTPUT_M = 0.128
USER_AGENT = "pi-auto-router-sync-models/1.0"

BENCH_ROW_RE = re.compile(
    r"^\|\s*(\d+)\s*\|\s*\[([^\]]+)\]\(/models/([^)]+)\)\s*\|"
    r"([^|]*)\|([^|]*)\|([^|]*)\|\s*([\d.]+)\s*\|([^|]*)\|([^|]*)\|$"
)
PRICE_RE = re.compile(r"\$([\d.,]+)")


@dataclass(frozen=True)
class LiveModel:
    id: str
    context: str
    max_out: str
    thinking: bool


@dataclass(frozen=True)
class BenchEntry:
    rank: int
    name: str
    slug: str
    score: float
    output_price: float | None
    supported: bool


@dataclass(frozen=True)
class PriceEntry:
    id: str
    input_per_m: float
    output_per_m: float
    cache_read_per_m: float


@dataclass(frozen=True)
class RankedModel:
    model: LiveModel
    bench: BenchEntry
    price: PriceEntry | None

    @property
    def output_price(self) -> float | None:
        if self.price is not None:
            return self.price.output_per_m
        return self.bench.output_price


def norm_tokens(raw: str) -> tuple[str, ...]:
    tail = raw.rsplit("/", 1)[-1].lower()
    cleaned = re.sub(r"[._]+", "-", tail)
    return tuple(t for t in cleaned.split("-") if t)


def match_by_tokens(model_id: str, candidates: dict[tuple[str, ...], object], allow_pro_suffix: bool = False):
    mt = norm_tokens(model_id)
    if mt in candidates:
        return candidates[mt]
    # Longest candidate prefix of model tokens (strips date/quant suffixes like -1017, -nvfp4).
    best = None
    best_len = 0
    for ct, val in candidates.items():
        if len(ct) < len(mt) and mt[: len(ct)] == ct and len(ct) > best_len:
            best = val
            best_len = len(ct)
    if best is not None:
        return best
    if allow_pro_suffix and (*mt, "pro") in candidates:
        return candidates[(*mt, "pro")]
    return None


def parse_pi_list_models(output: str, provider: str) -> list[LiveModel]:
    models: list[LiveModel] = []
    for line in output.splitlines():
        cols = line.split()
        if len(cols) < 5 or cols[0] != provider:
            continue
        model_id = cols[1]
        if model_id == "auto":
            continue
        models.append(
            LiveModel(
                id=model_id,
                context=cols[2],
                max_out=cols[3],
                thinking=cols[4].lower() == "yes",
            )
        )
    return models


def discover_models(provider: str) -> list[LiveModel]:
    try:
        proc = subprocess.run(
            ["pi", "--list-models"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("`pi` executable not found on PATH") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("`pi --list-models` timed out after 30s") from exc
    if proc.returncode != 0:
        raise RuntimeError(f"`pi --list-models` failed ({proc.returncode}): {proc.stderr.strip()}")
    models = parse_pi_list_models(proc.stdout, provider)
    if not models:
        raise RuntimeError(f"no live models found for provider {provider!r} via `pi --list-models`")
    return models


def http_get_text(url: str, timeout: int = 20) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8")


def parse_benchlm(markdown: str) -> list[BenchEntry]:
    entries: list[BenchEntry] = []
    for line in markdown.splitlines():
        m = BENCH_ROW_RE.match(line.strip())
        if not m:
            continue
        price_m = PRICE_RE.search(m.group(8))
        out_price = float(price_m.group(1).replace(",", "")) if price_m else None
        entries.append(
            BenchEntry(
                rank=int(m.group(1)),
                name=m.group(2).strip(),
                slug=m.group(3).strip(),
                score=float(m.group(7)),
                output_price=out_price,
                supported=re.match(r"^\s*supported\b", m.group(9).lower()) is not None,
            )
        )
    if not entries:
        raise RuntimeError("failed to parse any rankings from BenchLM markdown")
    return entries


def parse_openrouter(payload: dict) -> list[PriceEntry]:
    entries: list[PriceEntry] = []
    for item in payload.get("data", []):
        mid = item.get("id")
        pricing = item.get("pricing") or {}
        if not isinstance(mid, str) or ":" in mid:
            continue
        try:
            inp = float(pricing["prompt"]) * 1_000_000
            out = float(pricing["completion"]) * 1_000_000
        except (KeyError, TypeError, ValueError):
            continue
        if inp < 0 or out < 0:
            continue
        try:
            cache_read = float(pricing.get("input_cache_read", 0) or 0) * 1_000_000
        except (TypeError, ValueError):
            cache_read = 0.0
        entries.append(
            PriceEntry(id=mid, input_per_m=inp, output_per_m=out, cache_read_per_m=max(0.0, cache_read))
        )
    return entries


def estimate_turn_cost(ranked: RankedModel) -> float:
    if ranked.price is not None:
        inp = ranked.price.input_per_m
        cache_r = ranked.price.cache_read_per_m
        out = ranked.price.output_per_m
    elif ranked.bench.output_price is not None:
        # shortcut: BenchLM only publishes output price, upgrade if BenchLM adds input/cache columns
        out = ranked.bench.output_price
        inp = out / 5.0
        cache_r = inp / 20.0
    else:
        raise RuntimeError(f"no pricing available for frontier model {ranked.model.id}")
    return round(TURN_INPUT_M * inp + TURN_CACHE_READ_M * cache_r + TURN_OUTPUT_M * out, 2)


def select_tiers(
    live_models: list[LiveModel],
    bench_entries: list[BenchEntry],
    price_entries: list[PriceEntry],
    tie_band: float = FRONTIER_TIE_BAND,
) -> tuple[dict[str, RankedModel], list[RankedModel], list[RankedModel]]:
    bench_by_tok = {norm_tokens(b.slug): b for b in bench_entries}
    price_by_tok = {norm_tokens(p.id): p for p in price_entries}

    free_ranked: list[RankedModel] = []
    paid_ranked: list[RankedModel] = []
    for lm in live_models:
        bench = match_by_tokens(lm.id, bench_by_tok)
        if bench is None:
            continue
        price = match_by_tokens(lm.id, price_by_tok, allow_pro_suffix=True)
        rm = RankedModel(model=lm, bench=bench, price=price)
        if lm.id.startswith("rits/"):
            free_ranked.append(rm)
        elif lm.thinking:
            paid_ranked.append(rm)

    free_ranked.sort(key=lambda r: (-r.bench.score, r.bench.rank, r.model.id))
    paid_ranked.sort(key=lambda r: (-r.bench.score, r.bench.rank, r.model.id))

    if not free_ranked:
        raise RuntimeError("no ranked rits/* models found in live gateway catalog")
    if not paid_ranked:
        raise RuntimeError("no ranked paid thinking models found in live gateway catalog")

    strong = free_ranked[0]
    auditor = free_ranked[min(1, len(free_ranked) - 1)]
    workhorse = free_ranked[min(2, len(free_ranked) - 1)]

    paid_pool = [r for r in paid_ranked if r.bench.supported] or paid_ranked
    top_score = paid_pool[0].bench.score
    candidates = [r for r in paid_pool if r.bench.score >= top_score - tie_band and r.output_price is not None]
    if not candidates:
        candidates = [paid_pool[0]]
    frontier = min(candidates, key=lambda r: (r.output_price if r.output_price is not None else float("inf"), -r.bench.score, r.bench.rank))

    picks = {
        "strong": strong,
        "auditor": auditor,
        "researcher": auditor,
        "workhorse": workhorse,
        "frontier": frontier,
    }
    return picks, free_ranked, paid_ranked


def patch_configs(
    auto_cfg: dict,
    settings_cfg: dict | None,
    picks: dict[str, RankedModel],
    provider: str,
) -> tuple[dict, dict | None]:
    new_auto = json.loads(json.dumps(auto_cfg))
    old_workhorse = (auto_cfg.get("models") or {}).get("workhorse")

    strong_fq = f"{provider}/{picks['strong'].model.id}"
    auditor_fq = f"{provider}/{picks['auditor'].model.id}"
    researcher_fq = f"{provider}/{picks['researcher'].model.id}"
    workhorse_fq = f"{provider}/{picks['workhorse'].model.id}"
    frontier_fq = f"{provider}/{picks['frontier'].model.id}"

    models = new_auto.setdefault("models", {})
    models["strong"] = strong_fq
    models["auditor"] = auditor_fq
    models["researcher"] = researcher_fq
    models["workhorse"] = workhorse_fq

    if isinstance(new_auto.get("frontier"), dict):
        new_auto["frontier"]["model"] = frontier_fq
        new_auto["frontier"]["assumedCostPerRequestUsd"] = estimate_turn_cost(picks["frontier"])

    if settings_cfg is None:
        return new_auto, None

    new_settings = json.loads(json.dumps(settings_cfg))
    thinking = new_settings.setdefault("modelThinkingLevels", {})
    if old_workhorse and old_workhorse != workhorse_fq and thinking.get(old_workhorse) == "low":
        del thinking[old_workhorse]
    thinking[workhorse_fq] = "low"

    subagents = new_settings.get("subagents")
    if isinstance(subagents, dict):
        subagents["defaultModel"] = strong_fq
        overrides = subagents.get("agentOverrides")
        if isinstance(overrides, dict):
            role_map = {
                "worker": strong_fq,
                "oracle": strong_fq,
                "reviewer": auditor_fq,
                "evidence-auditor": auditor_fq,
                "researcher": researcher_fq,
                "scout": workhorse_fq,
            }
            for agent, target in role_map.items():
                if isinstance(overrides.get(agent), dict):
                    overrides[agent]["model"] = target

    return new_auto, new_settings


def format_json(data: dict) -> str:
    return json.dumps(data, indent=2) + "\n"


def print_diff(path: Path, old_cfg: dict, new_cfg: dict, old_text: str, new_text: str) -> bool:
    if old_cfg == new_cfg:
        print(f"No changes for {path}")
        return False
    diff = difflib.unified_diff(
        old_text.splitlines(keepends=True),
        new_text.splitlines(keepends=True),
        fromfile=f"{path} (current)",
        tofile=f"{path} (proposed)",
    )
    sys.stdout.writelines(diff)
    return True


def write_with_backup(path: Path, content: str) -> Path:
    backup = path.with_name(f"{path.name}.{int(time.time())}.pre-sync.bak")
    shutil.copy2(path, backup)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise
    return backup


def print_report(free_ranked: list[RankedModel], paid_ranked: list[RankedModel], picks: dict[str, RankedModel]) -> None:
    print("rits/* pool (BenchLM overall):")
    for r in free_ranked:
        print(f"  #{r.bench.rank:<3} {r.bench.score:5.1f}  {r.model.id}")
    print("\nTop 5 paid models (BenchLM overall + OpenRouter/BenchLM output $/1M):")
    for r in paid_ranked[:5]:
        price = f"${r.output_price:.2f}" if r.output_price is not None else "n/a"
        mark = " <- frontier" if r.model.id == picks["frontier"].model.id else ""
        print(f"  #{r.bench.rank:<3} {r.bench.score:5.1f}  {price:>7}  {r.model.id}{mark}")
    print(
        f"\nFrontier est. cost/req: ${estimate_turn_cost(picks['frontier']):.2f} "
        f"({picks['frontier'].model.id})\n"
    )


def self_check() -> None:
    sample_pi = "\n".join(
        [
            "provider  model                                             context  max-out  thinking  images",
            "enmaas    auto                                              1M       65.5K    yes       yes",
            "enmaas    gemini-4-neon                                     1.0M     65.5K    yes       yes",
            "enmaas    gpt-6.2-astra                                     272K     128K     yes       yes",
            "enmaas    rits/deepseek-ai/DeepSeek-V4.1-Flash-1017         1.0M     65.5K    yes       yes",
            "enmaas    rits/thinkingmachines/Inkling-2-Small             1.0M     65.5K    yes       yes",
            "enmaas    rits/zai-org/glm-5-3                              1.0M     65.5K    yes       no",
            "enmaas    rits/meta-models/Muse-Spark-Open-816B-A42B-NVFP4  1M       65.5K    yes       no",
        ]
    )
    live = parse_pi_list_models(sample_pi, "enmaas")
    assert len(live) == 6 and all(m.id != "auto" for m in live)

    sample_md = "\n".join(
        [
            "| 3 | [Gemini 4 Neon](/models/gemini-4-neon) | Google | Proprietary | 1M | 92.4 | $15.00 | Supported-ranked (37 source families) |",
            "| 4 | [GPT-6.2 Astra](/models/gpt-6-2-astra) | OpenAI | Proprietary | 1.05M | 91.4 | $40.00 | Supported-ranked (32 source families) |",
            "| 22 | [DeepSeek V4.1 Flash 1017](/models/deepseek-v4-1-flash) | DeepSeek | Open Weight | 1M | 70.6 | $1.20 | Supported-ranked (34 source families) |",
            "| 40 | [Inkling 2 Small](/models/inkling-2-small) | Thinking Machines Lab | Proprietary | 1M | 65.3 | $1.00 | Supported-ranked (18 source families) |",
            "| 45 | [GLM-5.3](/models/glm-5-3) | Z.AI | Open Weight | 1M | 63.4 | Self-hosted / varies | Supported-ranked (35 source families) |",
            "| 81 | [Muse Spark Open](/models/muse-spark-open) | Meta | Open Weight | 1M | 54.6 | Not listed | Supported-ranked (11 source families) |",
            "| 90 | [Muse Spark](/models/muse-spark) | Meta | Proprietary | 262K | 53.5 | Not listed | Supported-ranked (10 source families) |",
        ]
    )
    bench = parse_benchlm(sample_md)
    assert len(bench) == 7
    neg_bench = parse_benchlm(
        "| 91 | [Nope](/models/nope) | X | Proprietary | 128K | 50.0 | $10.00 | Not supported |\n"
        "| 92 | [Nope2](/models/nope2) | X | Proprietary | 128K | 49.0 | $10.00 | Unsupported |"
    )
    assert all(not entry.supported for entry in neg_bench), neg_bench

    sample_or = {
        "data": [
            {
                "id": "google/gemini-4-neon",
                "pricing": {"prompt": "0.000003", "completion": "0.000015", "input_cache_read": "0.00000015"},
            },
            {
                "id": "google/gemini-4-neon:batch",
                "pricing": {"prompt": "0.0000015", "completion": "0.0000075"},
            },
            {
                "id": "openai/gpt-6.2-astra-pro",
                "pricing": {"prompt": "0.000008", "completion": "0.00004", "input_cache_read": "0.0000004"},
            },
        ]
    }
    prices = parse_openrouter(sample_or)
    assert len(prices) == 2

    picks, free_r, _ = select_tiers(live, bench, prices)
    assert picks["strong"].model.id == "rits/deepseek-ai/DeepSeek-V4.1-Flash-1017"
    assert picks["auditor"].model.id == "rits/thinkingmachines/Inkling-2-Small"
    assert picks["workhorse"].model.id == "rits/zai-org/glm-5-3"
    assert free_r[-1].bench.slug == "muse-spark-open"
    assert picks["frontier"].model.id == "gemini-4-neon"
    assert estimate_turn_cost(picks["frontier"]) == 5.82

    auto_in = {
        "provider": "enmaas",
        "models": {"workhorse": "enmaas/rits/old", "strong": "x", "auditor": "x", "researcher": "x"},
        "frontier": {"model": "enmaas/old", "assumedCostPerRequestUsd": 2.0, "budgetUsd": 300},
    }
    settings_in = {
        "modelThinkingLevels": {"enmaas/rits/old": "low"},
        "subagents": {
            "defaultModel": "x",
            "agentOverrides": {
                "worker": {"model": "x", "thinking": "high"},
                "scout": {"model": "x", "thinking": "low"},
                "reviewer": {"model": "x", "thinking": "high"},
            },
        },
    }
    auto_out, settings_out = patch_configs(auto_in, settings_in, picks, "enmaas")
    assert auto_out["frontier"]["model"] == "enmaas/gemini-4-neon"
    assert auto_out["frontier"]["assumedCostPerRequestUsd"] == 5.82
    assert settings_out is not None
    assert "enmaas/rits/old" not in settings_out["modelThinkingLevels"]
    assert settings_out["modelThinkingLevels"]["enmaas/rits/zai-org/glm-5-3"] == "low"
    assert settings_out["subagents"]["agentOverrides"]["worker"]["thinking"] == "high"
    print("sync-models self-check passed")


def main() -> int:
    ap = argparse.ArgumentParser(description="Sync Pi router & subagent configs from BenchLM + OpenRouter.")
    ap.add_argument("--apply", action="store_true", help="Write changes (creates timestamped .bak backups first)")
    ap.add_argument("--auto-router", type=Path, default=DEFAULT_AUTO_ROUTER, help="Path to auto-router.json")
    ap.add_argument("--settings", type=Path, default=DEFAULT_SETTINGS, help="Path to settings.json")
    ap.add_argument("--provider", default=None, help="Override provider id (default: auto-router.json provider)")
    ap.add_argument("--tie-band", type=float, default=FRONTIER_TIE_BAND, help="Frontier score tie band (default: 1.5)")
    ap.add_argument("--self-check", action="store_true", help="Run offline unit checks and exit")
    args = ap.parse_args()

    if args.self_check:
        self_check()
        return 0

    auto_path = args.auto_router.expanduser()
    settings_path = args.settings.expanduser()
    auto_old = auto_path.read_text(encoding="utf-8")
    auto_cfg = json.loads(auto_old)
    provider = args.provider or auto_cfg.get("provider") or "enmaas"

    settings_old = settings_path.read_text(encoding="utf-8") if settings_path.exists() else None
    settings_cfg = json.loads(settings_old) if settings_old is not None else None

    live_models = discover_models(provider)
    try:
        bench_entries = parse_benchlm(http_get_text(BENCHLM_URL))
    except (urllib.error.URLError, TimeoutError) as exc:
        raise RuntimeError(f"BenchLM fetch failed: {exc}") from exc
    try:
        price_entries = parse_openrouter(json.loads(http_get_text(OPENROUTER_URL)))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"warning: OpenRouter fetch failed ({exc}); falling back to BenchLM output prices", file=sys.stderr)
        price_entries = []

    picks, free_ranked, paid_ranked = select_tiers(live_models, bench_entries, price_entries, tie_band=args.tie_band)
    print_report(free_ranked, paid_ranked, picks)

    new_auto, new_settings = patch_configs(auto_cfg, settings_cfg, picks, provider)
    auto_new = format_json(new_auto)
    settings_new = format_json(new_settings) if new_settings is not None else None

    auto_changed = print_diff(auto_path, auto_cfg, new_auto, auto_old, auto_new)
    settings_changed = (
        print_diff(settings_path, settings_cfg, new_settings, settings_old, settings_new)
        if settings_old is not None and settings_cfg is not None and settings_new is not None and new_settings is not None
        else False
    )

    if not args.apply:
        if auto_changed or settings_changed:
            print("\nDry-run only. Re-run with --apply to write these changes.")
        return 0

    if auto_changed:
        bak = write_with_backup(auto_path, auto_new)
        print(f"Updated {auto_path} (backup: {bak})")
    if settings_changed and settings_new is not None:
        bak = write_with_backup(settings_path, settings_new)
        print(f"Updated {settings_path} (backup: {bak})")
    if auto_changed or settings_changed:
        print("Run `/reload` in Pi to apply.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as err:
        print(f"error: {err}", file=sys.stderr)
        raise SystemExit(1)
