"""Comprehensive pytest suite for Layer 3 standalone Python Solana DevWatch desk."""

from __future__ import annotations

import dataclasses
import json
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

DESK_DIR = Path(__file__).resolve().parent.parent
if str(DESK_DIR) not in sys.path:
    sys.path.insert(0, str(DESK_DIR))

import book  # noqa: E402
import config  # noqa: E402
import enter  # noqa: E402
import facts  # noqa: E402
import grok  # noqa: E402
import jupiter  # noqa: E402
import pulse  # noqa: E402
import report  # noqa: E402
import rpc  # noqa: E402
import watch  # noqa: E402

SAMPLE_MINT = "So11111111111111111111111111111111111111112"
CREATOR_WALLET = "DevWallet1111111111111111111111111111111111"


def _clean_token() -> dict[str, Any]:
    return {
        "mint": SAMPLE_MINT,
        "symbol": "TEST",
        "creator": CREATOR_WALLET,
        "rugged": False,
        "risk_score": 15.0,
        "danger": [],
        "warn": [],
        "mint_authority": None,
        "freeze_authority": None,
        "lp_locked_pct": 95.0,
        "top10_pct": 22.0,
        "top10_accounts": ["Acc1", "Acc2", "Acc3"],
        "dev_pct": 2.0,
        "insiders": 0,
    }


def _clean_pool() -> dict[str, Any]:
    return {
        "symbol": "TEST",
        "price": 0.01,
        "liq_usd": 100000.0,
        "age_min": 120.0,
        "buys_1h": 40,
        "sells_1h": 25,
    }


def _make_cfg(tmp_path: Path, **overrides: Any) -> config.DeskConfig:
    return config.load_config(overrides={"dataDir": str(tmp_path), **overrides})


# ---------------------------------------------------------------------------
# 1. Config immutability & non-custodial guard
# ---------------------------------------------------------------------------


def test_config_is_frozen_and_rejects_private_keys(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    assert cfg.paperMode is True
    with pytest.raises(dataclasses.FrozenInstanceError):
        cfg.paperMode = False  # type: ignore[misc]

    with pytest.raises(ValueError, match="Non-custodial violation"):
        config.load_config(overrides={"privateKey": "never-allowed"})


# ---------------------------------------------------------------------------
# 2. 17 Fail-Closed Door Checks + AMM/LOCKER filtering + SKIP_MISSING_DATA
# ---------------------------------------------------------------------------


def test_facts_amm_and_locker_filtered_from_top10() -> None:
    raw = {
        "tokenMeta": {"symbol": "MEME"},
        "creator": CREATOR_WALLET,
        "creatorBalance": 20_000,
        "token": {"supply": 1_000_000, "mintAuthority": None, "freezeAuthority": None},
        "rugged": False,
        "score_normalised": 10,
        "risks": [],
        "knownAccounts": {
            "PoolVault": {"type": "AMM"},
            "LpLocker": {"type": "LOCKER"},
        },
        "topHolders": [
            {"address": "PoolVault", "owner": "PoolVault", "pct": 45.0},
            {"address": "LpLocker", "owner": "LpLocker", "pct": 25.0},
            {"address": "Whale1", "owner": "W1", "pct": 8.0},
            {"address": "Whale2", "owner": "W2", "pct": 7.0},
        ],
        "markets": [{"lp": {"baseUSD": 50000, "quoteUSD": 50000, "lpLockedPct": 92.0}}],
        "graphInsidersDetected": 0,
    }
    parsed = facts.parse_rugcheck_report(SAMPLE_MINT, raw)
    assert parsed["top10_pct"] == 15.0
    assert parsed["top10_accounts"] == ["Whale1", "Whale2"]
    assert parsed["dev_pct"] == 2.0
    assert facts.evaluate_door(parsed, _clean_pool()) is None


@pytest.mark.parametrize(
    ("mut_target", "key", "value", "expected_prefix"),
    [
        ("token", "risk_score", None, "SKIP_MISSING_DATA:risk_score"),
        ("token", "risk_score", "not-a-number", "SKIP_MISSING_DATA:risk_score"),
        ("token", "rugged", True, "already_rugged"),
        ("token", "mint_authority", "MintAuth111", "mint_open"),
        ("token", "freeze_authority", "FreezeAuth111", "freeze_open"),
        ("token", "danger", ["Honeypot"], "danger:Honeypot"),
        ("token", "risk_score", 55.0, "risk_score"),
        ("token", "lp_locked_pct", None, "SKIP_MISSING_DATA:lp_locked_pct"),
        ("token", "lp_locked_pct", 50.0, "lp_unlocked"),
        ("token", "top10_pct", None, "SKIP_MISSING_DATA:top10_pct"),
        ("token", "top10_pct", 45.0, "top10_heavy"),
        ("token", "dev_pct", None, "SKIP_MISSING_DATA:dev_pct"),
        ("token", "dev_pct", 9.0, "dev_holds"),
        ("token", "insiders", None, "SKIP_MISSING_DATA:insiders"),
        ("token", "insiders", 1, "insiders"),
        ("token", "creator", "", "SKIP_MISSING_DATA:creator"),
        ("pool", "price", None, "SKIP_MISSING_DATA:pool_price"),
        ("pool", "price", 0.0, "no_pool"),
        ("pool", "liq_usd", None, "SKIP_MISSING_DATA:liq_usd"),
        ("pool", "liq_usd", 10000.0, "thin_pool"),
        ("pool", "age_min", None, "SKIP_MISSING_DATA:age_min"),
        ("pool", "age_min", 10.0, "too_fresh"),
        ("pool", "age_min", 49 * 60, "too_old"),
        ("pool", "buys_1h", None, "SKIP_MISSING_DATA:txns_1h"),
        ("pool", "sells_1h", 0, "nobody_can_sell"),
    ],
)
def test_door_17_fail_closed_checks(
    mut_target: str, key: str, value: Any, expected_prefix: str
) -> None:
    tok = _clean_token()
    pl = _clean_pool()
    if mut_target == "token":
        tok[key] = value
    else:
        pl[key] = value
    result = facts.evaluate_door(tok, pl)
    assert result == expected_prefix


def test_door_ticket_too_big(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, ticketUsd=500.0, minLiquidityUsd=30000.0, maxTicketShare=0.01)
    pl = _clean_pool()
    pl["liq_usd"] = 35000.0  # 500 / 35000 = 1.43% > 1%
    assert facts.evaluate_door(_clean_token(), pl, cfg=cfg) == "ticket_too_big"


# ---------------------------------------------------------------------------
# 3. Concurrent book.py writes (zero resurrection on closed position)
# ---------------------------------------------------------------------------


def test_book_concurrent_close_and_pulse_zero_resurrection(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    snap = {"creator": CREATOR_WALLET, "dev0": 1000.0, "dev0_pct": 2.0, "holders0": {}}
    book.open_position(SAMPLE_MINT, "TEST", 0.01, 100000.0, snap, cfg=cfg)

    barrier = threading.Barrier(2)
    pulse_results: list[bool] = []

    def close_worker() -> None:
        barrier.wait()
        book.sell_position(SAMPLE_MINT, 1.0, 0.009, "dev_sold", cfg=cfg)

    def pulse_worker() -> None:
        barrier.wait()
        for _ in range(10):
            pulse_results.append(book.update_position_pulse(SAMPLE_MINT, "steady", cfg=cfg))

    t1 = threading.Thread(target=close_worker)
    t2 = threading.Thread(target=pulse_worker)
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    # After close_worker finishes, position MUST be absent and subsequent pulse MUST be a no-op
    assert SAMPLE_MINT not in book.load_positions(cfg)
    assert book.update_position_pulse(SAMPLE_MINT, "rising", cfg=cfg) is False
    assert SAMPLE_MINT not in book.load_positions(cfg)


def test_book_daily_loss_limit_blocks_new_entries(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, dailyLossLimitUsd=50.0)
    book.record_trade(SAMPLE_MINT, "TEST", "close", 0.005, 10.0, -55.0, "price_stop", cfg=cfg)
    assert book.guard_entry("AnotherMint111111111111111111111111111111", cfg=cfg) == "halted_daily_loss"


# ---------------------------------------------------------------------------
# 4. RPC 429 retry + None closed account = 0 balance + public RPC warning
# ---------------------------------------------------------------------------


def test_rpc_429_exponential_backoff_and_null_closed_account(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    calls = {"count": 0}
    sleeps: list[float] = []

    def flaky_post(_url: str, _payload: dict[str, Any], _timeout: float) -> dict[str, Any]:
        calls["count"] += 1
        if calls["count"] < 3:
            raise rpc.RpcRateLimitError("HTTP 429")
        return {
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "value": [
                    {"data": {"parsed": {"info": {"tokenAmount": {"uiAmount": 500.0}}}}},
                    None,  # closed/emptied token account
                ]
            },
        }

    balances = rpc.multiple_account_balances(
        ["AccAlive", "AccClosed"],
        cfg=cfg,
        http_post=flaky_post,
        sleep_fn=sleeps.append,
    )
    assert calls["count"] == 3
    assert sleeps == [0.5, 1.0]
    assert balances == {"AccAlive": 500.0, "AccClosed": 0.0}

    warn = rpc.warn_if_public_rpc_overloaded(3, cfg=cfg)
    assert warn is not None and "429" in warn


# ---------------------------------------------------------------------------
# 5. Jupiter Quote v6 slippage fill + priority fee + reactionDelaySec haircut
# ---------------------------------------------------------------------------


def test_jupiter_quote_slippage_priority_fee_and_reaction_haircut(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, reactionDelaySec=15.0, priorityFeeSol=0.0005)

    def mock_quote(_url: str, _timeout: float) -> dict[str, Any]:
        return {"outAmount": "2500000", "priceImpactPct": "0.012"}  # 1.2% price impact

    buy_fill = jupiter.simulate_paper_fill(
        SAMPLE_MINT, "BUY", 25.0, 0.01, cfg=cfg, http_get=mock_quote, sol_price_usd=200.0
    )
    # 1.2% impact + 15s * 5bps = 0.75% reaction haircut = 1.95% total slippage
    assert buy_fill.price_impact_pct == pytest.approx(1.2, abs=1e-4)
    assert buy_fill.reaction_haircut_pct == pytest.approx(0.75, abs=1e-4)
    assert buy_fill.total_slippage_pct == pytest.approx(1.95, abs=1e-4)
    assert buy_fill.effective_price == pytest.approx(0.01 * 1.0195, rel=1e-6)
    assert buy_fill.priority_fee_usd == pytest.approx(0.10, abs=1e-6)

    sell_fill = jupiter.simulate_paper_fill(
        SAMPLE_MINT, "SELL", 25.0, 0.01, cfg=cfg, http_get=mock_quote, sol_price_usd=200.0
    )
    assert sell_fill.effective_price == pytest.approx(0.01 * (1.0 - 0.0195), rel=1e-6)


# ---------------------------------------------------------------------------
# 6. xAI daily budget cap & exact cost_in_usd_ticks billing
# ---------------------------------------------------------------------------


def test_xai_daily_budget_cap_and_cost_ticks_billing(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, dailyXaiBudgetUsd=0.50)

    def mock_xai_post(_url: str, _body: dict[str, Any], _headers: dict[str, str], _timeout: float) -> dict[str, Any]:
        return {
            "output_text": '{"state": "steady", "warnings": [], "note": "ok"}',
            "usage": {
                "cost_in_usd_ticks": 5_000_000_000,  # $0.50 exactly
                "server_side_tool_usage_details": {"x_posts_fetched": 12},
            },
        }

    res = grok.ask("pulse", "sys", {"mint": SAMPLE_MINT}, cfg=cfg, api_key="test-key", http_post=mock_xai_post)
    assert res["state"] == "steady"
    assert book.daily_xai_spend(cfg=cfg) == pytest.approx(0.50, abs=1e-5)

    # Next call MUST be blocked by hard dailyXaiBudgetUsd cap before hitting network
    with pytest.raises(grok.XaiBudgetExceededError):
        grok.ask("pulse", "sys", {"mint": SAMPLE_MINT}, cfg=cfg, api_key="test-key", http_post=mock_xai_post)


# ---------------------------------------------------------------------------
# 7. Causal tripwire priority order (dev_sold beats price_stop)
# ---------------------------------------------------------------------------


def test_watch_causal_priority_dev_sold_beats_price_stop(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, devSellArmMinPct=0.5, devSellTriggerDropPct=25.0, priceStopLossPct=30.0)
    snap = {
        "creator": CREATOR_WALLET,
        "dev0": 1000.0,
        "dev0_pct": 2.0,
        "holders0": {"Acc1": 500.0, "Acc2": 500.0},
    }
    book.open_position(SAMPLE_MINT, "TEST", 0.01, 100000.0, snap, cfg=cfg, now_ts=1_700_000_000.0)

    # Both dev_sold (-50% dev balance) AND price_stop (-40% price) are triggered simultaneously
    events = watch.evaluate_tick(
        cfg=cfg,
        now_ts=1_700_000_060.0,
        pool_fetcher=lambda _m: {"price": 0.006, "liq_usd": 95000.0},
        dev_balance_fn=lambda _o, _m: 500.0,
        holders_balance_fn=lambda _accs: {"Acc1": 500.0, "Acc2": 500.0},
        quote_http_get=lambda _u, _t: {"outAmount": "1000", "priceImpactPct": "0.005"},
    )
    assert any("DEV_SOLD" in e for e in events)
    trades = book.load_trades(cfg)
    close_rows = [t for t in trades if t["action"] == "close"]
    assert len(close_rows) == 1
    assert close_rows[0]["reason"] == "dev_sold"


# ---------------------------------------------------------------------------
# 8. post_exit_1h_return backfill + REA report output
# ---------------------------------------------------------------------------


def test_post_exit_1h_return_backfill_and_rea_report(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    t0 = time.time() - 7200.0  # 2 hours ago
    snap = {"creator": CREATOR_WALLET, "dev0": 1000.0, "dev0_pct": 2.0, "holders0": {}}

    book.record_check({"mint": SAMPLE_MINT, "symbol": "TEST", "stage": "door", "verdict": "BUY", "confidence": 1.0, "reason": "ok"}, cfg=cfg)
    book.record_check({"mint": "BadMint", "symbol": "BAD", "stage": "door", "verdict": "SKIP", "confidence": 0.0, "reason": "mint_open"}, cfg=cfg)
    book.open_position(SAMPLE_MINT, "TEST", 0.01, 100000.0, snap, cfg=cfg, now_ts=t0)
    book.sell_position(SAMPLE_MINT, 1.0, 0.009, "dev_sold", fee_usd=0.05, cfg=cfg, now_ts=t0 + 60.0)

    # 2h later, token dumped to 0.0045 (-50% post exit -> saved us -50%)
    updated = watch.backfill_post_exit_returns(
        cfg=cfg,
        now_ts=time.time(),
        pool_fetcher=lambda _m: {"price": 0.0045, "liq_usd": 20000.0},
    )
    assert updated == 1

    scorecard = report.build_scorecard(cfg=cfg)
    assert scorecard["screened_total"] == 2
    assert scorecard["door_pass_rate_pct"] == 50.0
    assert scorecard["exit_causes"] == {"dev_sold": 1}
    assert scorecard["median_post_exit_1h_return_pct"] == pytest.approx(-50.0, abs=0.1)
    assert scorecard["rea_gate_status"] == "1 / 150"

    text = report.format_report(scorecard)
    assert "SOLANA DEVWATCH REA SCORECARD" in text
    assert "1 / 150" in text
    assert "-50.00%" in text


def test_pulse_defaults_to_zero_cost_fail_open_steady(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    snap = {"creator": CREATOR_WALLET, "dev0": 1000.0, "dev0_pct": 2.0, "holders0": {}}
    book.open_position(SAMPLE_MINT, "TEST", 0.01, 100000.0, snap, cfg=cfg)

    def failing_qwen(_url: str, _body: dict[str, Any], _headers: dict[str, str], _timeout: float) -> dict[str, Any]:
        raise TimeoutError("qwen4 offline")

    events = pulse.run_pulse(
        cfg=cfg,
        pool_fetcher=lambda _m: _clean_pool(),
        qwen_post=failing_qwen,
    )
    assert any("unread -> steady" in e for e in events)
    assert book.load_positions(cfg)[SAMPLE_MINT]["pulse"] == "steady"


def test_enter_aborts_when_rpc_snapshot_fails(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path)
    verdict = enter.run_entry(
        SAMPLE_MINT,
        cfg=cfg,
        token_fetcher=lambda _m: _clean_token(),
        pool_fetcher=lambda _m: _clean_pool(),
        snapshot_fn=lambda _t: (_ for _ in ()).throw(RuntimeError("rpc timeout")),
        use_xai=False,
    )
    assert verdict["verdict"] == "SKIP"
    assert verdict["stage"] == "rpc"
    assert SAMPLE_MINT not in book.load_positions(cfg)


# ---------------------------------------------------------------------------
# 9. Regression tests for schema parity, fail-closed facts, HITL watch, Jupiter abs()
# ---------------------------------------------------------------------------


def test_to_shared_dict_matches_exact_22_schema_keys(tmp_path: Path) -> None:
    schema_path = DESK_DIR / "solana-guard-config.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    schema_keys = set(schema["properties"].keys())
    assert len(schema_keys) == 22

    cfg = _make_cfg(tmp_path)
    shared = config.to_shared_dict(cfg)
    assert set(shared.keys()) == schema_keys
    assert len(shared) == 22


def test_facts_missing_graph_insiders_fails_closed() -> None:
    raw = {
        "tokenMeta": {"symbol": "MEME"},
        "creator": CREATOR_WALLET,
        "creatorBalance": 20_000,
        "token": {"supply": 1_000_000, "mintAuthority": None, "freezeAuthority": None},
        "rugged": False,
        "score_normalised": 10,
        "risks": [],
        "knownAccounts": {},
        "topHolders": [{"address": "Whale1", "owner": "W1", "pct": 8.0}],
        "markets": [{"lp": {"baseUSD": 50000, "quoteUSD": 50000, "lpLockedPct": 92.0}}],
        "graphInsidersDetected": None,
    }
    parsed = facts.parse_rugcheck_report(SAMPLE_MINT, raw)
    assert parsed["insiders"] is None
    assert facts.evaluate_door(parsed, _clean_pool()) == "SKIP_MISSING_DATA:insiders"


def test_facts_absent_mint_or_freeze_authority_fails_closed() -> None:
    base_raw = {
        "tokenMeta": {"symbol": "MEME"},
        "creator": CREATOR_WALLET,
        "creatorBalance": 20_000,
        "token": {"supply": 1_000_000, "freezeAuthority": None},
        "rugged": False,
        "score_normalised": 10,
        "risks": [],
        "knownAccounts": {},
        "topHolders": [{"address": "Whale1", "owner": "W1", "pct": 8.0}],
        "markets": [{"lp": {"baseUSD": 50000, "quoteUSD": 50000, "lpLockedPct": 92.0}}],
        "graphInsidersDetected": 0,
    }
    # Absent mintAuthority key fails closed
    parsed_missing_mint = facts.parse_rugcheck_report(SAMPLE_MINT, base_raw)
    assert facts.evaluate_door(parsed_missing_mint, _clean_pool()) == "SKIP_MISSING_DATA:mint_authority"

    # Explicit None passes as revoked
    raw_revoked = {**base_raw, "token": {"supply": 1_000_000, "mintAuthority": None, "freezeAuthority": None}}
    parsed_revoked = facts.parse_rugcheck_report(SAMPLE_MINT, raw_revoked)
    assert facts.evaluate_door(parsed_revoked, _clean_pool()) is None


def test_facts_zero_liquidity_returns_thin_pool_without_zero_division(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, minLiquidityUsd=0.0)
    pl = _clean_pool()
    pl["liq_usd"] = 0.0
    assert facts.evaluate_door(_clean_token(), pl, cfg=cfg) == "thin_pool"


def test_watch_live_hitl_alerts_without_auto_closing_and_allows_track_close(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, paperMode=False, devSellArmMinPct=0.5, devSellTriggerDropPct=25.0)
    snap = {
        "creator": CREATOR_WALLET,
        "dev0": 1000.0,
        "dev0_pct": 2.0,
        "holders0": {"Acc1": 500.0},
    }
    book.open_position(SAMPLE_MINT, "TEST", 0.01, 100000.0, snap, cfg=cfg, now_ts=1_700_000_000.0)

    # Trigger dev_sold while DexScreener is ALSO down to verify on-chain checks still run
    events = watch.evaluate_tick(
        cfg=cfg,
        now_ts=1_700_000_060.0,
        pool_fetcher=lambda _m: (_ for _ in ()).throw(RuntimeError("dexscreener 503")),
        dev_balance_fn=lambda _o, _m: 500.0,
        holders_balance_fn=lambda _accs: {"Acc1": 500.0},
    )
    assert any("SELL NOW" in e and "DEV_SOLD" in e for e in events)
    positions = book.load_positions(cfg)
    assert SAMPLE_MINT in positions
    assert positions[SAMPLE_MINT].get("exit_alerted") is True

    # Human operator sells in wallet and runs track-close -> succeeds cleanly
    pnl, trade_id = book.sell_position(SAMPLE_MINT, 1.0, 0.008, "manual_close", cfg=cfg)
    assert isinstance(trade_id, str) and len(trade_id) > 0
    assert pnl < 0
    assert SAMPLE_MINT not in book.load_positions(cfg)


def test_jupiter_negative_price_impact_uses_abs(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, reactionDelaySec=0.0, priorityFeeSol=0.0)

    # Small negative decimal string "-0.012" -> +1.2% adverse impact
    buy_small = jupiter.simulate_paper_fill(
        SAMPLE_MINT,
        "BUY",
        25.0,
        0.01,
        cfg=cfg,
        http_get=lambda _u, _t: {"outAmount": "2500000", "priceImpactPct": "-0.012"},
    )
    assert buy_small.price_impact_pct == pytest.approx(1.2, abs=1e-4)
    assert buy_small.effective_price > 0.01

    # Large negative string "-1.5" (triggers >99% branch) -> +1.5% adverse impact, never negative
    buy_large = jupiter.simulate_paper_fill(
        SAMPLE_MINT,
        "BUY",
        25.0,
        0.01,
        cfg=cfg,
        http_get=lambda _u, _t: {"outAmount": "2500000", "priceImpactPct": "-1.5"},
    )
    assert buy_large.price_impact_pct == pytest.approx(1.5, abs=1e-4)
    assert buy_large.effective_price > 0.01
