"""Lead scanner ($0/day DexScreener token profiles/boosts default, opt-in xAI x_search).

- Defaults to $0/day DexScreener latest Solana token profiles & boosts.
- Opt-in xAI scan only when XAI_API_KEY is set and today's spend < cfg.dailyXaiBudgetUsd.
- Deduplicates against checks.csv and routes every valid base58 mint through enter.run().
"""

from __future__ import annotations

import csv
import re
from typing import Any, Callable

try:
    from . import enter, facts, grok
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
    from .prompts import SCAN_PROMPT
except ImportError:  # pragma: no cover - direct script execution
    import enter, facts, grok
    from config import DEFAULT_CONFIG, DeskConfig, load_config
    from prompts import SCAN_PROMPT

DEXSCREENER_PROFILES_URL = "https://api.dexscreener.com/token-profiles/latest/v1"
DEXSCREENER_BOOSTS_URL = "https://api.dexscreener.com/token-boosts/latest/v1"
BASE58_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")


def discover_dexscreener_leads(
    http_get: facts.HttpGetFn = facts.default_http_get,
    max_leads: int = 8,
) -> list[str]:
    """Fetch $0/day Solana token leads from DexScreener profiles and boosts."""
    mints: list[str] = []
    seen: set[str] = set()
    for url in (DEXSCREENER_PROFILES_URL, DEXSCREENER_BOOSTS_URL):
        try:
            items = http_get(url, 15.0)
        except Exception:
            continue
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            if str(item.get("chainId", "")).lower() != "solana":
                continue
            mint = str(item.get("tokenAddress") or "").strip()
            if BASE58_RE.match(mint) and mint not in seen:
                seen.add(mint)
                mints.append(mint)
                if len(mints) >= max_leads:
                    return mints
    return mints


def discover_leads(
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_get: facts.HttpGetFn = facts.default_http_get,
    xai_ask: Callable[..., dict[str, Any]] = grok.ask,
    max_leads: int = 8,
) -> list[str]:
    """Discover Solana mints via $0/day DexScreener + opt-in xAI when budgeted."""
    leads = discover_dexscreener_leads(http_get=http_get, max_leads=max_leads)
    if grok.is_xai_enabled(cfg=cfg):
        try:
            resp = xai_ask(
                "scan",
                SCAN_PROMPT,
                {"chain": "solana"},
                days_back=1,
                effort="low",
                cfg=cfg,
            )
            for item in (resp.get("leads") or [])[:max_leads]:
                mint = str((item or {}).get("mint") or "").strip()
                if BASE58_RE.match(mint) and mint not in leads:
                    leads.append(mint)
        except Exception:
            pass
    return leads[:max_leads]


def _seen_mints(cfg: DeskConfig) -> set[str]:
    if not cfg.checks_path.is_file():
        return set()
    with open(cfg.checks_path, "r", newline="", encoding="utf-8") as handle:
        return {row.get("mint", "") for row in csv.DictReader(handle)}


def run_scan(
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_get: facts.HttpGetFn = facts.default_http_get,
    enter_fn: Callable[[str], dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Run one scan cycle and return entry verdicts for unseen leads."""
    seen = _seen_mints(cfg)
    results: list[dict[str, Any]] = []
    runner = enter_fn or (lambda m: enter.run_entry(m, cfg=cfg))
    for mint in discover_leads(cfg=cfg, http_get=http_get):
        if mint in seen:
            continue
        seen.add(mint)
        verdict = runner(mint)
        results.append(verdict)
    return results


if __name__ == "__main__":
    cfg = load_config()
    for v in run_scan(cfg=cfg):
        if v.get("verdict") == "BUY":
            print(f"{v.get('symbol')}: BUY {v.get('confidence', 0):.2f} | {v.get('action')}")
