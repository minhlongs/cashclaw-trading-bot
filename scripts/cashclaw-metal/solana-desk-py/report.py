"""REA Scorecard & Daily Desk Report.

Reads exclusively from CSV ledgers (checks.csv, trades.csv, costs.csv) and
positions.json — never from LLM memory.
"""

from __future__ import annotations

import csv
import statistics
import time
from collections import Counter
from typing import Any

try:
    from . import book
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
except ImportError:  # pragma: no cover - direct script execution
    import book
    from config import DEFAULT_CONFIG, DeskConfig, load_config

REA_GATE_TARGET = 150


def _read_csv_rows(path: Any, day: str | None = None) -> list[dict[str, str]]:
    if not path.is_file():
        return []
    with open(path, "r", newline="", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    if day is not None:
        return [r for r in rows if r.get("time", "").startswith(day)]
    return rows


def build_scorecard(cfg: DeskConfig = DEFAULT_CONFIG, day: str | None = None) -> dict[str, Any]:
    """Compute REA scorecard metrics from CSV ledgers."""
    target_day = day or time.strftime("%Y-%m-%d")
    all_checks = _read_csv_rows(cfg.checks_path)
    day_checks = [r for r in all_checks if r.get("time", "").startswith(target_day)]
    day_costs = _read_csv_rows(cfg.costs_path, day=target_day)

    all_trades = book.load_trades(cfg)
    closed_trades = [t for t in all_trades if t.get("action") in ("close", "partial")]
    day_exits = [t for t in closed_trades if t.get("time", "").startswith(target_day)]

    screened_total = len(all_checks)
    door_killed = sum(1 for r in all_checks if r.get("stage") == "door" and r.get("verdict") == "SKIP")
    door_passed = max(0, screened_total - door_killed)
    door_pass_rate = (door_passed / screened_total * 100.0) if screened_total > 0 else 0.0

    exit_causes = Counter(t.get("reason", "unknown") for t in closed_trades)

    post_1h_values: list[float] = []
    for t in closed_trades:
        raw = t.get("post_exit_1h_return", "")
        if raw != "":
            try:
                post_1h_values.append(float(raw))
            except ValueError:
                continue
    median_post_1h = statistics.median(post_1h_values) if post_1h_values else None

    net_pnl = sum(float(t.get("pnl") or 0.0) for t in closed_trades)
    day_pnl = sum(float(t.get("pnl") or 0.0) for t in day_exits)
    day_api_cost = sum(float(c.get("usd") or 0.0) for c in day_costs)
    day_x_posts = sum(int(c.get("x_posts") or 0) for c in day_costs)

    completed_n = len(closed_trades)
    rea_status = "READY" if completed_n >= REA_GATE_TARGET else f"{completed_n} / {REA_GATE_TARGET}"

    return {
        "day": target_day,
        "mode": "PAPER" if cfg.paperMode else "LIVE_HITL",
        "screened_total": screened_total,
        "screened_today": len(day_checks),
        "door_pass_rate_pct": round(door_pass_rate, 2),
        "exit_causes": dict(exit_causes),
        "median_post_exit_1h_return_pct": round(median_post_1h, 2) if median_post_1h is not None else None,
        "net_jupiter_pnl_usd": round(net_pnl, 4),
        "day_pnl_usd": round(day_pnl, 4),
        "daily_api_cost_usd": round(day_api_cost, 5),
        "daily_x_posts": day_x_posts,
        "completed_exits": completed_n,
        "rea_gate_target": REA_GATE_TARGET,
        "rea_gate_status": rea_status,
        "open_positions": [
            f"{p.get('symbol')}({p.get('pulse')})" for p in book.load_positions(cfg).values()
        ],
    }


def format_report(scorecard: dict[str, Any]) -> str:
    """Format REA scorecard into a concise human-readable report."""
    causes = ", ".join(f"{k}={v}" for k, v in sorted(scorecard["exit_causes"].items())) or "none"
    med = (
        f"{scorecard['median_post_exit_1h_return_pct']:+.2f}%"
        if scorecard["median_post_exit_1h_return_pct"] is not None
        else "n/a"
    )
    open_str = ", ".join(scorecard["open_positions"]) or "none"
    lines = [
        f"SOLANA DEVWATCH REA SCORECARD | {scorecard['day']} | {scorecard['mode']}",
        f"Screened: {scorecard['screened_total']} (today {scorecard['screened_today']}) | "
        f"Door pass rate: {scorecard['door_pass_rate_pct']:.1f}%",
        f"Exit causes: {causes}",
        f"Median post_exit_1h_return: {med} | REA gate: {scorecard['rea_gate_status']}",
        f"Net Jupiter-adjusted PnL: ${scorecard['net_jupiter_pnl_usd']:+.2f} "
        f"(today ${scorecard['day_pnl_usd']:+.2f}) | "
        f"Daily API cost: ${scorecard['daily_api_cost_usd']:.4f} ({scorecard['daily_x_posts']} X posts)",
        f"Open positions: {open_str}",
    ]
    return "\n".join(lines)


if __name__ == "__main__":
    cfg = load_config()
    print(format_report(build_scorecard(cfg=cfg)))
