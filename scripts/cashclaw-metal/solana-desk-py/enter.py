"""Entry funnel: limits -> 17-check door -> optional pulse/xAI -> snapshot -> Jupiter paper fill.

First 'no' ends it. If RPC snapshot fails, trade is aborted (we never guard what we cannot see).
100% non-custodial: paperMode=False only writes pending.json and prints APPROVAL NEEDED.
"""

from __future__ import annotations

import json
import sys
from typing import Any, Callable

try:
    from . import book, facts, grok, jupiter, rpc
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
    from .prompts import ENTRY_PROMPT
except ImportError:  # pragma: no cover - direct script execution
    import book, facts, grok, jupiter, rpc
    from config import DEFAULT_CONFIG, DeskConfig, load_config
    from prompts import ENTRY_PROMPT


def check_entry(
    mint: str,
    cfg: DeskConfig = DEFAULT_CONFIG,
    token_fetcher: Callable[[str], dict[str, Any]] = facts.fetch_token,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
    snapshot_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    xai_ask: Callable[..., dict[str, Any]] = grok.ask,
    use_xai: bool | None = None,
) -> dict[str, Any]:
    """Evaluate one Solana mint through limits -> 17-check door -> optional xAI -> RPC snapshot."""
    # 1. Portfolio limits (zero network calls if blocked)
    limit_reason = book.guard_entry(mint, cfg=cfg)
    if limit_reason:
        return {"stage": "limits", "verdict": "SKIP", "confidence": 0.0, "reason": limit_reason}

    # 2. Fetch deterministic on-chain + pool facts
    try:
        token = token_fetcher(mint)
        pool = pool_fetcher(mint)
    except Exception as exc:
        return {"stage": "door", "verdict": "SKIP", "confidence": 0.0, "reason": f"source_down:{exc}"}

    # 3. 17 fail-closed deterministic door checks
    door_fail = facts.evaluate_door(token, pool, cfg=cfg)
    if door_fail:
        return {
            "stage": "door",
            "verdict": "SKIP",
            "confidence": 0.0,
            "reason": door_fail,
            "symbol": token.get("symbol") or (pool or {}).get("symbol"),
        }

    symbol = (pool or {}).get("symbol") or token.get("symbol") or mint[:6]
    price = float((pool or {})["price"])
    liq_usd = float((pool or {})["liq_usd"])

    # 4. Optional xAI social check (only when opted in & under dailyXaiBudgetUsd)
    should_use_xai = grok.is_xai_enabled(cfg=cfg) if use_xai is None else use_xai
    verdict = "BUY"
    confidence = 1.0
    reason = "door_passed_zero_cost"
    x_read = "onchain_only"

    if should_use_xai:
        try:
            ans = xai_ask("entry", ENTRY_PROMPT, {"token": token, "pool": pool}, cfg=cfg)
        except Exception as exc:
            return {
                "stage": "grok",
                "verdict": "SKIP",
                "confidence": 0.0,
                "reason": f"grok_failed:{exc}",
                "symbol": symbol,
            }
        verdict = str(ans.get("verdict") or "SKIP").upper()
        confidence = float(ans.get("confidence") or 0.0)
        reason = str(ans.get("why") or "")
        x_read = str(ans.get("x_read") or "")
        if verdict == "BUY" and confidence < cfg.minConfidence:
            verdict = "SKIP"
            reason = f"low_confidence:{confidence:.2f}"

    out: dict[str, Any] = {
        "stage": "grok" if should_use_xai else "door",
        "verdict": verdict,
        "confidence": confidence,
        "symbol": symbol,
        "reason": reason,
        "x_read": x_read,
        "price": price,
        "liq_usd": liq_usd,
    }

    # 5. Mandatory RPC entry snapshot (aborts trade if snapshot fails)
    if verdict == "BUY":
        snap_call = snapshot_fn or (lambda t: rpc.capture_snapshot(t, cfg=cfg))
        try:
            snap = snap_call(token)
            snap["x_read"] = x_read
            out["snap"] = snap
        except Exception as exc:
            out.update(
                verdict="SKIP",
                stage="rpc",
                reason=f"snapshot_failed:{exc}",
            )

    return out


def run_entry(
    mint: str,
    cfg: DeskConfig = DEFAULT_CONFIG,
    token_fetcher: Callable[[str], dict[str, Any]] = facts.fetch_token,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
    snapshot_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
    quote_http_get: jupiter.HttpGetFn = jupiter.default_http_get,
    xai_ask: Callable[..., dict[str, Any]] = grok.ask,
    use_xai: bool | None = None,
) -> dict[str, Any]:
    """Run full entry funnel, record check, and execute Jupiter paper fill or HITL approval."""
    verdict = check_entry(
        mint,
        cfg=cfg,
        token_fetcher=token_fetcher,
        pool_fetcher=pool_fetcher,
        snapshot_fn=snapshot_fn,
        xai_ask=xai_ask,
        use_xai=use_xai,
    )
    book.record_check({"mint": mint, **verdict}, cfg=cfg)

    if verdict["verdict"] == "BUY":
        snap = verdict.pop("snap")
        if cfg.paperMode:
            try:
                fill = jupiter.simulate_paper_fill(
                    mint,
                    "BUY",
                    cfg.ticketUsd,
                    verdict["price"],
                    cfg=cfg,
                    http_get=quote_http_get,
                )
                entry_price = fill.effective_price
                snap["entry_priority_fee_usd"] = fill.priority_fee_usd
                snap["entry_slippage_pct"] = fill.total_slippage_pct
                book.open_position(
                    mint,
                    verdict["symbol"],
                    entry_price,
                    verdict["liq_usd"],
                    snap,
                    usd=cfg.ticketUsd,
                    cfg=cfg,
                )
                verdict["effective_price"] = entry_price
                verdict["action"] = (
                    f"PAPER BUY ${cfg.ticketUsd:.2f} at {entry_price:.8g} "
                    f"(slip {fill.total_slippage_pct:.2f}%, fee ${fill.priority_fee_usd:.4f})"
                )
            except Exception as exc:
                verdict.update(verdict="SKIP", stage="jupiter", reason=f"quote_failed:{exc}")
        else:
            book.save_pending(
                mint,
                {"symbol": verdict["symbol"], "liq_usd": verdict["liq_usd"], "snap": snap},
                cfg=cfg,
            )
            verdict["action"] = (
                f"APPROVAL NEEDED: buy ${cfg.ticketUsd:.2f} of {verdict['symbol']} in your own wallet, "
                f"then run: python3 book.py track-add {mint} {cfg.ticketUsd} <fill_price>"
            )
    else:
        verdict.pop("snap", None)

    return verdict


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python3 enter.py <mint>")
        raise SystemExit(1)
    print(json.dumps(run_entry(sys.argv[1].strip(), cfg=load_config()), indent=2))
