"""Deterministic 17-check fail-closed entry door (ZERO LLM involvement).

Fetches RugCheck + DexScreener data using stdlib urllib.request (injectable
http_get for unit tests). Filters AMM and LOCKER accounts from topHolders
using RugCheck knownAccounts before computing top-10 concentration.
Any missing, None, or non-numeric field fails closed with SKIP_MISSING_DATA.
"""

from __future__ import annotations

import json
import math
import time
import urllib.request
from typing import Any, Callable

try:
    from .config import DEFAULT_CONFIG, DeskConfig
except ImportError:  # pragma: no cover - direct script execution
    from config import DEFAULT_CONFIG, DeskConfig

RUGCHECK_BASE = "https://api.rugcheck.xyz/v1/tokens"
DEXSCREENER_BASE = "https://api.dexscreener.com/tokens/v1/solana"

HttpGetFn = Callable[[str, float], Any]

_MISSING = object()


def default_http_get(url: str, timeout: float = 15.0) -> Any:
    """Stdlib HTTP GET returning parsed JSON."""
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "cashclaw-solana-desk/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _is_valid_number(value: Any) -> bool:
    if isinstance(value, bool) or value is None:
        return False
    try:
        num = float(value)
    except (TypeError, ValueError):
        return False
    return math.isfinite(num)


def parse_rugcheck_report(mint: str, data: dict[str, Any]) -> dict[str, Any]:
    """Normalize a RugCheck report, filtering AMM and LOCKER accounts from topHolders."""
    token_obj = data.get("token") or {}
    known = data.get("knownAccounts") or {}

    def _is_pool_or_locker(holder: dict[str, Any]) -> bool:
        tag = known.get(holder.get("owner")) or known.get(holder.get("address")) or {}
        return str(tag.get("type", "")).upper() in ("AMM", "LOCKER")

    raw_holders = data.get("topHolders") or []
    holders = [h for h in raw_holders if isinstance(h, dict) and not _is_pool_or_locker(h)]

    markets = sorted(
        data.get("markets") or [],
        reverse=True,
        key=lambda m: float((m.get("lp") or {}).get("baseUSD") or 0)
        + float((m.get("lp") or {}).get("quoteUSD") or 0),
    )
    lp = (markets[0].get("lp") or {}) if markets else {}
    supply = token_obj.get("supply")
    creator_balance = data.get("creatorBalance")
    risks = data.get("risks") or []

    top10_pct: float | None = None
    if holders:
        top10_pct = round(sum(float(h.get("pct") or 0.0) for h in holders[:10]), 2)

    dev_pct: float | None = None
    if _is_valid_number(supply) and float(supply) > 0 and _is_valid_number(creator_balance):
        dev_pct = round(float(creator_balance) / float(supply) * 100.0, 2)

    graph_insiders = data.get("graphInsidersDetected")
    insiders: int | None = None
    if _is_valid_number(graph_insiders):
        insiders = sum(1 for h in holders if h.get("insider")) + int(graph_insiders)

    if "mintAuthority" in token_obj:
        mint_authority = token_obj["mintAuthority"]
    elif "mintAuthority" in data:
        mint_authority = data["mintAuthority"]
    else:
        mint_authority = _MISSING

    if "freezeAuthority" in token_obj:
        freeze_authority = token_obj["freezeAuthority"]
    elif "freezeAuthority" in data:
        freeze_authority = data["freezeAuthority"]
    else:
        freeze_authority = _MISSING

    return {
        "mint": mint,
        "symbol": (data.get("tokenMeta") or {}).get("symbol"),
        "creator": data.get("creator"),
        "rugged": bool(data.get("rugged")),
        "risk_score": data.get("score_normalised"),
        "danger": [x.get("name") for x in risks if isinstance(x, dict) and x.get("level") == "danger"],
        "warn": [x.get("name") for x in risks if isinstance(x, dict) and x.get("level") == "warn"],
        "mint_authority": mint_authority,
        "freeze_authority": freeze_authority,
        "lp_locked_pct": lp.get("lpLockedPct"),
        "top10_pct": top10_pct,
        "top10_accounts": [h.get("address") for h in holders[:10] if h.get("address")],
        "dev_pct": dev_pct,
        "insiders": insiders,
    }


def fetch_token(mint: str, http_get: HttpGetFn = default_http_get) -> dict[str, Any]:
    """Fetch and normalize RugCheck report for a Solana mint."""
    data = http_get(f"{RUGCHECK_BASE}/{mint}/report", 20.0)
    if not isinstance(data, dict):
        raise ValueError("RugCheck response is not a JSON object")
    return parse_rugcheck_report(mint, data)


def parse_dexscreener_pool(
    mint: str,
    data: Any,
    now_ms: float | None = None,
) -> dict[str, Any] | None:
    """Normalize the deepest Solana pool from a DexScreener token response."""
    pairs = data if isinstance(data, list) else (data.get("pairs") or [] if isinstance(data, dict) else [])
    matching = [p for p in pairs if isinstance(p, dict) and (p.get("baseToken") or {}).get("address") == mint]
    if not matching:
        return None
    best = max(matching, key=lambda x: float((x.get("liquidity") or {}).get("usd") or 0.0))
    h1 = (best.get("txns") or {}).get("h1") or {}
    born = best.get("pairCreatedAt")
    now = (time.time() * 1000.0) if now_ms is None else now_ms
    age_min = round((now - float(born)) / 60000.0, 2) if _is_valid_number(born) else None

    raw_price = best.get("priceUsd")
    price = float(raw_price) if _is_valid_number(raw_price) else None
    raw_liq = (best.get("liquidity") or {}).get("usd")
    liq_usd = float(raw_liq) if _is_valid_number(raw_liq) else None

    return {
        "symbol": (best.get("baseToken") or {}).get("symbol"),
        "price": price,
        "liq_usd": liq_usd,
        "age_min": age_min,
        "buys_1h": h1.get("buys"),
        "sells_1h": h1.get("sells"),
        "pair_address": best.get("pairAddress"),
    }


def fetch_pool(
    mint: str,
    http_get: HttpGetFn = default_http_get,
    now_ms: float | None = None,
) -> dict[str, Any] | None:
    """Fetch and normalize the deepest DexScreener pool for a Solana mint."""
    data = http_get(f"{DEXSCREENER_BASE}/{mint}", 15.0)
    return parse_dexscreener_pool(mint, data, now_ms=now_ms)


def evaluate_door(
    token: dict[str, Any] | None,
    pool: dict[str, Any] | None,
    cfg: DeskConfig = DEFAULT_CONFIG,
) -> str | None:
    """Run all 17 deterministic fail-closed checks. Returns None on PASS or failure code."""
    if not isinstance(token, dict):
        return "SKIP_MISSING_DATA:token"

    # 1. RugCheck risk_score present and numeric
    if not _is_valid_number(token.get("risk_score")):
        return "SKIP_MISSING_DATA:risk_score"
    # 2. Not already rugged
    if token.get("rugged"):
        return "already_rugged"
    # 3. Mint authority revoked (absent key fails closed; explicit None = revoked)
    mint_auth = token.get("mint_authority", _MISSING)
    if mint_auth is _MISSING:
        return "SKIP_MISSING_DATA:mint_authority"
    if mint_auth:
        return "mint_open"
    # 4. Freeze authority revoked (absent key fails closed; explicit None = revoked)
    freeze_auth = token.get("freeze_authority", _MISSING)
    if freeze_auth is _MISSING:
        return "SKIP_MISSING_DATA:freeze_authority"
    if freeze_auth:
        return "freeze_open"
    # 5. Zero danger-level RugCheck flags
    dangers = token.get("danger") or []
    if dangers:
        return f"danger:{dangers[0]}"
    # 6. Risk score within threshold
    if float(token["risk_score"]) > cfg.maxRiskScore:
        return "risk_score"
    # 7. LP locked percentage present and >= minLpLockedPct
    if not _is_valid_number(token.get("lp_locked_pct")):
        return "SKIP_MISSING_DATA:lp_locked_pct"
    if float(token["lp_locked_pct"]) < cfg.minLpLockedPct:
        return "lp_unlocked"
    # 8. Top-10 concentration (excluding AMM/LOCKER) present and <= maxTop10HoldPct
    if not _is_valid_number(token.get("top10_pct")):
        return "SKIP_MISSING_DATA:top10_pct"
    if float(token["top10_pct"]) > cfg.maxTop10HoldPct:
        return "top10_heavy"
    # 9. Dev holding percentage present and <= maxDevHoldPct
    if not _is_valid_number(token.get("dev_pct")):
        return "SKIP_MISSING_DATA:dev_pct"
    if float(token["dev_pct"]) > cfg.maxDevHoldPct:
        return "dev_holds"
    # 10. Insiders count present and <= maxInsiders
    if not _is_valid_number(token.get("insiders")):
        return "SKIP_MISSING_DATA:insiders"
    if int(token["insiders"]) > cfg.maxInsiders:
        return "insiders"
    # 11. Creator wallet must exist so watch.py has a dev wallet to monitor
    creator = token.get("creator")
    if not isinstance(creator, str) or not creator.strip():
        return "SKIP_MISSING_DATA:creator"
    # 12. Pool exists with valid positive price
    if not isinstance(pool, dict) or not _is_valid_number(pool.get("price")):
        return "SKIP_MISSING_DATA:pool_price"
    if float(pool["price"]) <= 0:
        return "no_pool"
    # 13. Pool liquidity present and >= minLiquidityUsd
    if not _is_valid_number(pool.get("liq_usd")):
        return "SKIP_MISSING_DATA:liq_usd"
    liq_usd = float(pool["liq_usd"])
    if liq_usd <= 0 or liq_usd < cfg.minLiquidityUsd:
        return "thin_pool"
    # 14. Ticket size <= maxTicketShare of pool liquidity
    if cfg.ticketUsd / liq_usd > cfg.maxTicketShare:
        return "ticket_too_big"
    # 15. Token age present and >= minAgeMinutes
    if not _is_valid_number(pool.get("age_min")):
        return "SKIP_MISSING_DATA:age_min"
    age_min = float(pool["age_min"])
    if age_min < cfg.minAgeMinutes:
        return "too_fresh"
    # 16. Token age <= maxAgeHours * 60
    if age_min > cfg.maxAgeHours * 60.0:
        return "too_old"
    # 17. Honeypot check: buys_1h and sells_1h present; >= 20 buys with 0 sells fails
    if not _is_valid_number(pool.get("buys_1h")) or not _is_valid_number(pool.get("sells_1h")):
        return "SKIP_MISSING_DATA:txns_1h"
    if int(pool["buys_1h"]) >= 20 and int(pool["sells_1h"]) == 0:
        return "nobody_can_sell"

    return None
