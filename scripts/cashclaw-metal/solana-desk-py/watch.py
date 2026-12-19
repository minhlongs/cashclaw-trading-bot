"""Continuous on-chain position watcher with ZERO blind-minute gap and graceful SIGTERM stop.

Strict causal exit priority:
  1. dev_sold
  2. top10_exit
  3. lp_drop
  4. social_pulse (dead = sell all, fading = sell half once)
  5. price_stop (stop_loss / take_profit / trailing_stop)
  6. time_stop

Also backfills post_exit_1h_return for trades closed >= 1h ago for REA evaluation.
"""

from __future__ import annotations

import argparse
import signal
import time
from typing import Any, Callable

try:
    import websockets  # type: ignore[import-not-found]  # optional

    HAS_WEBSOCKETS = True
except ImportError:
    websockets = None
    HAS_WEBSOCKETS = False

try:
    from . import book, facts, jupiter, rpc
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
except ImportError:  # pragma: no cover - direct script execution
    import book, facts, jupiter, rpc
    from config import DEFAULT_CONFIG, DeskConfig, load_config


def _compute_exit_fill(
    mint: str,
    usd_notional: float,
    screen_price: float,
    cfg: DeskConfig,
    quote_http_get: jupiter.HttpGetFn | None = None,
) -> tuple[float, float]:
    """Return (effective_exit_price, priority_fee_usd). Never blocks an exit if Jupiter errors."""
    if not cfg.paperMode or screen_price <= 0:
        return screen_price, 0.0
    try:
        fill = jupiter.simulate_paper_fill(
            mint,
            "SELL",
            max(1.0, usd_notional),
            screen_price,
            cfg=cfg,
            http_get=quote_http_get or jupiter.default_http_get,
        )
        return fill.effective_price, fill.priority_fee_usd
    except Exception:
        # Fallback: apply reaction-delay haircut so an exit is never blocked by quote downtime
        haircut_pct = (cfg.reactionDelaySec * jupiter.ADVERSE_HAIRUT_PER_SEC_BPS) / 100.0
        eff = max(0.0, screen_price * (1.0 - haircut_pct / 100.0))
        fee = round(cfg.priorityFeeSol * jupiter.DEFAULT_SOL_PRICE_USD, 6)
        return eff, fee


def backfill_post_exit_returns(
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
) -> int:
    """Backfill post_exit_1h_return (%) for trades closed >= 3600s ago."""
    ts = time.time() if now_ts is None else now_ts
    updated_count = 0
    for row in book.load_trades(cfg):
        if row.get("action") not in ("close", "partial"):
            continue
        if row.get("post_exit_1h_return"):
            continue
        raw_closed = row.get("closed_at")
        if not raw_closed:
            continue
        try:
            closed_ts = float(raw_closed)
            exit_price = float(row.get("price") or 0.0)
        except ValueError:
            continue
        if ts - closed_ts < 3600.0 or exit_price <= 0:
            continue
        try:
            pool = pool_fetcher(row["mint"])
        except Exception:
            continue
        now_price = float((pool or {}).get("price") or 0.0)
        ret_pct = ((now_price / exit_price) - 1.0) * 100.0
        if book.backfill_post_exit_1h_return(row["trade_id"], ret_pct, cfg=cfg):
            updated_count += 1
    return updated_count


def evaluate_tick(
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
    dev_balance_fn: Callable[[str, str], float] | None = None,
    holders_balance_fn: Callable[[list[str]], dict[str, float]] | None = None,
    quote_http_get: jupiter.HttpGetFn | None = None,
) -> list[str]:
    """Run one causal evaluation tick across all open positions."""
    ts = time.time() if now_ts is None else now_ts
    events: list[str] = []
    positions = book.load_positions(cfg)

    warn_msg = rpc.warn_if_public_rpc_overloaded(len(positions), cfg=cfg)
    if warn_msg:
        events.append(warn_msg)

    get_dev = dev_balance_fn or (lambda owner, m: rpc.wallet_balance(owner, m, cfg=cfg))
    get_holders = holders_balance_fn or (lambda accs: rpc.multiple_account_balances(accs, cfg=cfg))

    for mint, pos in list(positions.items()):
        symbol = str(pos["symbol"])
        pool: dict[str, Any] | None = None
        pool_error: Exception | None = None
        try:
            pool = pool_fetcher(mint)
        except Exception as exc:
            pool_error = exc
            events.append(
                f"{symbol}: dexscreener down ({exc}), running on-chain checks only"
            )

        if pool_error is None and (not pool or not pool.get("price") or float(pool["price"]) <= 0):
            if cfg.paperMode:
                book.sell_position(mint, 1.0, 0.0, "pool_gone", cfg=cfg, now_ts=ts)
                events.append(f"{symbol}: POOL_GONE -> closed at 0.0")
            else:
                book.update_position(mint, cfg=cfg, exit_alerted=True)
                events.append(
                    f"{symbol}: POOL_GONE -> SELL NOW in your wallet (position kept open for track-close)"
                )
            continue

        entry = float(pos["entry"])
        if pool is not None:
            price = float(pool["price"])
            peak = max(float(pos["peak"]), price)
            if peak > float(pos["peak"]):
                book.update_position(mint, cfg=cfg, peak=peak)
            pct = (price / entry - 1.0) * 100.0
        else:
            price = float(pos.get("peak") or entry)
            peak = float(pos["peak"])
            pct = 0.0

        def _execute_exit(frac: float, reason: str, detail: str = "") -> None:
            size = "all" if frac >= 1.0 else f"{int(frac * 100)}%"
            if not cfg.paperMode:
                book.update_position(mint, cfg=cfg, exit_alerted=True)
                events.append(
                    f"{symbol}: {reason.upper()} {detail}-> SELL NOW in your wallet: {size} at {pct:+.1f}% "
                    f"(run track-close {mint} <fill_price> after selling)"
                )
                return

            notional = float(pos["qty"]) * frac * price
            eff_price, fee_usd = _compute_exit_fill(
                mint, notional, price, cfg=cfg, quote_http_get=quote_http_get
            )
            pnl, _ = book.sell_position(
                mint, frac, eff_price, reason, fee_usd=fee_usd, cfg=cfg, now_ts=ts
            )
            events.append(
                f"{symbol}: {reason.upper()} {detail}-> sold {size} at {pct:+.1f}%, pnl ${pnl:+.2f}"
            )

        # 1. dev_sold (highest causal priority — runs even if DexScreener is down)
        if float(pos.get("dev0_pct") or 0.0) >= cfg.devSellArmMinPct and float(pos.get("dev0") or 0.0) > 0:
            try:
                dev_now = get_dev(str(pos["creator"]), mint)
                drop_pct = (1.0 - dev_now / float(pos["dev0"])) * 100.0
                if drop_pct >= cfg.devSellTriggerDropPct:
                    _execute_exit(1.0, "dev_sold", f"(dev -{drop_pct:.1f}%) ")
                    continue
            except Exception as exc:
                events.append(f"{symbol}: rpc degraded ({exc}), dev check skipped this tick")

        # 2. top10_exit (runs even if DexScreener is down)
        holders0 = pos.get("holders0") or {}
        if holders0:
            try:
                now_map = get_holders(list(holders0.keys()))
                before = sum(float(v) for v in holders0.values())
                after = sum(float(v) for v in now_map.values())
                gone = sum(
                    1 for addr, val in now_map.items() if float(val) == 0.0 and float(holders0.get(addr, 0.0)) > 0.0
                )
                peel_pct = (1.0 - after / before) * 100.0 if before > 0 else 0.0
                if peel_pct >= cfg.top10ExitTriggerDropPct or gone >= cfg.top10GoneCount:
                    _execute_exit(1.0, "top10_exit", f"(top10 -{peel_pct:.1f}%, {gone} emptied) ")
                    continue
            except Exception as exc:
                events.append(f"{symbol}: rpc degraded ({exc}), top10 check skipped this tick")

        if pool is None:
            continue

        # 3. lp_drop
        liq0 = float(pos.get("liq0") or 0.0)
        liq_now = float(pool.get("liq_usd") or 0.0)
        if liq0 > 0 and liq_now < liq0 * (1.0 - cfg.lpDropTriggerPct / 100.0):
            drop_lp = (1.0 - liq_now / liq0) * 100.0
            _execute_exit(1.0, "lp_drop", f"(LP -{drop_lp:.1f}%) ")
            continue

        # 4. social_pulse (dead = sell all, fading = sell half once)
        pulse_state = str(pos.get("pulse") or "unread")
        if pulse_state == "dead":
            _execute_exit(1.0, "social_pulse", "(pulse=dead) ")
            continue
        if pulse_state == "fading" and not pos.get("trimmed_on_fade"):
            _execute_exit(cfg.pulseFadingSellFrac, "social_pulse", "(pulse=fading) ")
            book.update_position(mint, cfg=cfg, trimmed_on_fade=True)
            continue

        # 5. price_stop (stop loss, take profit, trailing stop)
        if pct <= -cfg.priceStopLossPct:
            _execute_exit(1.0, "price_stop", f"(stop {pct:.1f}%) ")
            continue
        if not pos.get("took") and pct >= cfg.takeProfitPct:
            _execute_exit(cfg.takeProfitFrac, "take_profit", f"(+{pct:.1f}%) ")
            book.update_position(mint, cfg=cfg, took=True)
            continue
        if pos.get("took") and price <= peak * (1.0 - cfg.trailingStopPct / 100.0):
            _execute_exit(1.0, "trailing_stop", f"(from peak {peak:.8g}) ")
            continue

        # 6. time_stop
        hours_held = (ts - float(pos["opened"])) / 3600.0
        if hours_held >= cfg.timeStopHours and pct < cfg.timeStopMinPct:
            _execute_exit(1.0, "time_stop", f"({hours_held:.1f}h, {pct:+.1f}%) ")

    backfill_post_exit_returns(cfg=cfg, now_ts=ts, pool_fetcher=pool_fetcher)
    return events


def run_continuous(
    cfg: DeskConfig = DEFAULT_CONFIG,
    max_ticks: int | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> None:
    """Run continuous watch loop with ZERO blind-minute gap and graceful SIGTERM stop."""
    stop_requested = False

    def _handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    ticks = 0
    while not stop_requested:
        for event in evaluate_tick(cfg=cfg):
            print(time.strftime("%H:%M:%S"), event, flush=True)
        ticks += 1
        if max_ticks is not None and ticks >= max_ticks:
            break
        if stop_requested:
            break
        sleep_fn(cfg.pollIntervalSec)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Continuous Solana DevWatch position watcher")
    parser.add_argument("--config", type=str, default=None, help="Optional JSON config path")
    parser.add_argument("--max-ticks", type=int, default=None, help="Stop after N ticks (testing)")
    args = parser.parse_args()
    desk_cfg = load_config(args.config)
    run_continuous(cfg=desk_cfg, max_ticks=args.max_ticks)
