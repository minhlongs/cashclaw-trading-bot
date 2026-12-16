"""Atomic, flock-protected position book and append-only CSV ledgers.

Fixes the read-modify-write race condition between watch.py and pulse.py:
- Every read-modify-write of positions.json acquires an exclusive fcntl.flock.
- Writes go to a tempfile in the same directory followed by atomic os.replace.
- update_position_pulse() is a strict no-op if watch.py already closed the position
  (closed positions can NEVER be resurrected).
- Tracks post_exit_1h_return on closed trades for REA evaluation.
"""

from __future__ import annotations

import contextlib
import csv
import fcntl
import json
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Iterator

try:
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
except ImportError:  # pragma: no cover - direct script execution
    from config import DEFAULT_CONFIG, DeskConfig, load_config

TRADE_FIELDS = [
    "trade_id",
    "time",
    "closed_at",
    "mint",
    "symbol",
    "action",
    "price",
    "usd",
    "pnl",
    "reason",
    "post_exit_1h_return",
]

CHECK_FIELDS = ["time", "mint", "symbol", "stage", "verdict", "confidence", "reason"]
COST_FIELDS = ["time", "job", "usd", "x_posts"]


@contextlib.contextmanager
def _file_lock(lock_path: Path) -> Iterator[None]:
    """Acquire an exclusive advisory lock via fcntl.flock."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "a+", encoding="utf-8") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


def _atomic_write_text(path: Path, content: str) -> None:
    """Write content to a temp file in the same directory and atomically replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            tmp_file.write(content)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())
        os.replace(tmp_name, path)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _read_positions_unlocked(path: Path) -> dict[str, dict[str, Any]]:
    if not path.is_file():
        return {}
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        return {}
    data = json.loads(raw)
    return data if isinstance(data, dict) else {}


def _write_positions_unlocked(path: Path, book: dict[str, dict[str, Any]]) -> None:
    _atomic_write_text(path, json.dumps(book, indent=2, sort_keys=True))


def _append_csv_row(path: Path, fieldnames: list[str], row: dict[str, Any]) -> None:
    lock_path = path.with_suffix(path.suffix + ".lock")
    with _file_lock(lock_path):
        path.parent.mkdir(parents=True, exist_ok=True)
        is_new = not path.is_file() or path.stat().st_size == 0
        with open(path, "a", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames)
            if is_new:
                writer.writeheader()
            writer.writerow({k: row.get(k, "") for k in fieldnames})


def load_positions(cfg: DeskConfig = DEFAULT_CONFIG) -> dict[str, dict[str, Any]]:
    """Read current open positions under shared lock."""
    lock_path = cfg.positions_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        return _read_positions_unlocked(cfg.positions_path)


def update_position(mint: str, cfg: DeskConfig = DEFAULT_CONFIG, **fields: Any) -> bool:
    """Atomically update fields on an open position. Returns False if already closed."""
    lock_path = cfg.positions_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        book = _read_positions_unlocked(cfg.positions_path)
        if mint not in book:
            return False
        book[mint].update(fields)
        _write_positions_unlocked(cfg.positions_path, book)
        return True


def update_position_pulse(
    mint: str,
    pulse: str,
    last_pulse: float | None = None,
    cfg: DeskConfig = DEFAULT_CONFIG,
) -> bool:
    """Safely update pulse state. Strict no-op if watch.py already closed the position."""
    ts = time.time() if last_pulse is None else last_pulse
    return update_position(mint, cfg=cfg, pulse=pulse, last_pulse=ts)


def record_check(row: dict[str, Any], cfg: DeskConfig = DEFAULT_CONFIG) -> None:
    """Append a screening decision to checks.csv."""
    payload = {"time": time.strftime("%Y-%m-%d %H:%M"), **row}
    _append_csv_row(cfg.checks_path, CHECK_FIELDS, payload)


def record_cost(job: str, usd: float, x_posts: int = 0, cfg: DeskConfig = DEFAULT_CONFIG) -> None:
    """Append an API cost entry to costs.csv."""
    _append_csv_row(
        cfg.costs_path,
        COST_FIELDS,
        {
            "time": time.strftime("%Y-%m-%d %H:%M"),
            "job": job,
            "usd": round(float(usd), 6),
            "x_posts": int(x_posts),
        },
    )


def load_trades(cfg: DeskConfig = DEFAULT_CONFIG) -> list[dict[str, str]]:
    """Read all rows from trades.csv."""
    if not cfg.trades_path.is_file():
        return []
    lock_path = cfg.trades_path.with_suffix(".csv.lock")
    with _file_lock(lock_path):
        with open(cfg.trades_path, "r", newline="", encoding="utf-8") as handle:
            return list(csv.DictReader(handle))


def record_trade(
    mint: str,
    symbol: str,
    action: str,
    price: float,
    usd: float,
    pnl: float,
    reason: str,
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
) -> str:
    """Append a trade row to trades.csv and return its trade_id."""
    ts = time.time() if now_ts is None else now_ts
    trade_id = uuid.uuid4().hex[:12]
    closed_at = f"{ts:.3f}" if action in ("close", "partial") else ""
    _append_csv_row(
        cfg.trades_path,
        TRADE_FIELDS,
        {
            "trade_id": trade_id,
            "time": time.strftime("%Y-%m-%d %H:%M", time.localtime(ts)),
            "closed_at": closed_at,
            "mint": mint,
            "symbol": symbol,
            "action": action,
            "price": f"{price:.12g}",
            "usd": f"{usd:.4f}",
            "pnl": f"{pnl:.4f}",
            "reason": reason,
            "post_exit_1h_return": "",
        },
    )
    return trade_id


def backfill_post_exit_1h_return(
    trade_id: str,
    return_pct: float,
    cfg: DeskConfig = DEFAULT_CONFIG,
) -> bool:
    """Atomically record post_exit_1h_return (%) for a previously closed trade."""
    if not cfg.trades_path.is_file():
        return False
    lock_path = cfg.trades_path.with_suffix(".csv.lock")
    with _file_lock(lock_path):
        with open(cfg.trades_path, "r", newline="", encoding="utf-8") as handle:
            rows = list(csv.DictReader(handle))
        updated = False
        for row in rows:
            if row.get("trade_id") == trade_id and row.get("post_exit_1h_return") == "":
                row["post_exit_1h_return"] = f"{return_pct:.4f}"
                updated = True
                break
        if not updated:
            return False
        lines: list[str] = []
        import io

        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=TRADE_FIELDS)
        writer.writeheader()
        for row in rows:
            writer.writerow({k: row.get(k, "") for k in TRADE_FIELDS})
        lines.append(buf.getvalue())
        _atomic_write_text(cfg.trades_path, "".join(lines))
        return True


def daily_realized_pnl(cfg: DeskConfig = DEFAULT_CONFIG, day: str | None = None) -> float:
    """Sum realized PnL for the given YYYY-MM-DD (defaults to today)."""
    target_day = day or time.strftime("%Y-%m-%d")
    total = 0.0
    for row in load_trades(cfg):
        if row.get("time", "").startswith(target_day) and row.get("action") != "open":
            try:
                total += float(row.get("pnl") or 0.0)
            except ValueError:
                continue
    return total


def daily_xai_spend(cfg: DeskConfig = DEFAULT_CONFIG, day: str | None = None) -> float:
    """Sum xAI API spend in USD for the given YYYY-MM-DD."""
    if not cfg.costs_path.is_file():
        return 0.0
    target_day = day or time.strftime("%Y-%m-%d")
    total = 0.0
    with open(cfg.costs_path, "r", newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            if row.get("time", "").startswith(target_day):
                try:
                    total += float(row.get("usd") or 0.0)
                except ValueError:
                    continue
    return total


def guard_entry(mint: str, cfg: DeskConfig = DEFAULT_CONFIG, now_ts: float | None = None) -> str | None:
    """Check portfolio risk limits before any network call. Returns block reason or None."""
    ts = time.time() if now_ts is None else now_ts
    day = time.strftime("%Y-%m-%d", time.localtime(ts))
    positions = load_positions(cfg)
    trades = load_trades(cfg)

    if daily_realized_pnl(cfg, day=day) <= -cfg.dailyLossLimitUsd:
        return "halted_daily_loss"
    if mint in positions:
        return "already_open"
    if len(positions) >= cfg.maxOpenPositions:
        return "max_open"
    opens_today = sum(
        1 for t in trades if t.get("action") == "open" and t.get("time", "").startswith(day)
    )
    if opens_today >= cfg.maxEntriesPerDay:
        return "max_entries_today"
    cutoff = time.strftime("%Y-%m-%d %H:%M", time.localtime(ts - cfg.cooldownHours * 3600))
    if any(
        t.get("mint") == mint and t.get("action") == "close" and t.get("time", "") >= cutoff
        for t in trades
    ):
        return "cooldown"
    return None


def open_position(
    mint: str,
    symbol: str,
    price: float,
    liq_usd: float,
    snap: dict[str, Any],
    usd: float | None = None,
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Atomically open a position and record the entry trade."""
    if price <= 0:
        raise ValueError("Entry price must be positive")
    ticket = cfg.ticketUsd if usd is None else float(usd)
    ts = time.time() if now_ts is None else now_ts
    qty = ticket / price

    position: dict[str, Any] = {
        "symbol": symbol,
        "entry": price,
        "qty0": qty,
        "qty": qty,
        "peak": price,
        "liq0": liq_usd,
        "opened": ts,
        "took": False,
        "pulse": "unread",
        "last_pulse": 0.0,
        "trimmed_on_fade": False,
        **snap,
    }
    lock_path = cfg.positions_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        book = _read_positions_unlocked(cfg.positions_path)
        book[mint] = position
        _write_positions_unlocked(cfg.positions_path, book)

    record_trade(mint, symbol, "open", price, ticket, 0.0, "entry", cfg=cfg, now_ts=ts)
    return position


def sell_position(
    mint: str,
    frac_of_original: float,
    price: float,
    reason: str,
    fee_usd: float = 0.0,
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
) -> tuple[float, str | None]:
    """Atomically sell a fraction (1.0 = full close) of an open position.

    Returns (realized_pnl_usd, trade_id). If position is already closed, returns (0.0, None).
    """
    ts = time.time() if now_ts is None else now_ts
    lock_path = cfg.positions_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        book = _read_positions_unlocked(cfg.positions_path)
        if mint not in book:
            return 0.0, None
        pos = book[mint]
        qty_to_sell = min(float(pos["qty"]), float(pos["qty0"]) * frac_of_original)
        pnl = qty_to_sell * (price - float(pos["entry"])) - float(fee_usd)
        pos["qty"] = float(pos["qty"]) - qty_to_sell
        action = "close" if pos["qty"] <= float(pos["qty0"]) * 1e-6 else "partial"
        symbol = str(pos["symbol"])
        if action == "close":
            del book[mint]
        _write_positions_unlocked(cfg.positions_path, book)

    trade_id = record_trade(
        mint, symbol, action, price, qty_to_sell * price, pnl, reason, cfg=cfg, now_ts=ts
    )
    return pnl, trade_id


def save_pending(mint: str, payload: dict[str, Any], cfg: DeskConfig = DEFAULT_CONFIG) -> None:
    """Save a pending human-in-the-loop approval snapshot (live non-custodial mode)."""
    lock_path = cfg.pending_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        pend = _read_positions_unlocked(cfg.pending_path)
        pend[mint] = payload
        _write_positions_unlocked(cfg.pending_path, pend)


def pop_pending(mint: str, cfg: DeskConfig = DEFAULT_CONFIG) -> dict[str, Any] | None:
    """Pop a pending human-in-the-loop approval snapshot."""
    lock_path = cfg.pending_path.with_suffix(".json.lock")
    with _file_lock(lock_path):
        pend = _read_positions_unlocked(cfg.pending_path)
        item = pend.pop(mint, None)
        if item is not None:
            _write_positions_unlocked(cfg.pending_path, pend)
        return item


def main(argv: list[str] | None = None) -> int:
    """Manual non-custodial tracking helpers: track-add / track-close."""
    args = sys.argv[1:] if argv is None else argv
    if len(args) < 2:
        print("Usage: python3 book.py track-add <mint> <usd> <fill_price> | track-close <mint> <price>")
        return 1
    cfg = load_config()
    cmd, mint = args[0], args[1]
    if cmd in ("track-add", "add"):
        if len(args) < 4:
            print("Usage: python3 book.py track-add <mint> <usd> <fill_price>")
            return 1
        snap_item = pop_pending(mint, cfg=cfg)
        if snap_item is None:
            print("No pending snapshot for this mint. Run enter.py first.")
            return 1
        open_position(
            mint,
            snap_item["symbol"],
            float(args[3]),
            float(snap_item["liq_usd"]),
            snap_item["snap"],
            usd=float(args[2]),
            cfg=cfg,
        )
        print(f"{snap_item['symbol']} added to book. watch.py now guards it.")
        return 0
    if cmd in ("track-close", "close"):
        if len(args) < 3:
            print("Usage: python3 book.py track-close <mint> <price>")
            return 1
        pnl, _ = sell_position(mint, 1.0, float(args[2]), "manual", cfg=cfg)
        print(f"{pnl:+.2f}")
        return 0
    print(f"Unknown command: {cmd}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
