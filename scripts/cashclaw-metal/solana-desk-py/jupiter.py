"""Jupiter Quote API v6 paper executor with real price impact, priority fee, and reaction-delay haircut.

Replaces naive screen-price paper fills with realistic Jupiter v6 routing quotes.
100% non-custodial: only calls the read-only quote endpoint, never signs or submits transactions.
"""

from __future__ import annotations

import json
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable

try:
    from .config import DEFAULT_CONFIG, DeskConfig
except ImportError:  # pragma: no cover - direct script execution
    from config import DEFAULT_CONFIG, DeskConfig

JUPITER_QUOTE_URL = "https://quote-api.jup.ag/v6/quote"
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
USDC_DECIMALS = 6
DEFAULT_SOL_PRICE_USD = 150.0
ADVERSE_HAIRUT_PER_SEC_BPS = 5.0  # 5 bps per second of reaction delay

HttpGetFn = Callable[[str, float], Any]


def default_http_get(url: str, timeout: float = 15.0) -> Any:
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "cashclaw-solana-desk/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


@dataclass(frozen=True)
class PaperFill:
    side: str  # "BUY" | "SELL"
    screen_price: float
    effective_price: float
    price_impact_pct: float
    reaction_haircut_pct: float
    priority_fee_usd: float
    total_slippage_pct: float
    out_amount_raw: int


def fetch_quote(
    input_mint: str,
    output_mint: str,
    amount_raw: int,
    slippage_bps: int = 100,
    http_get: HttpGetFn = default_http_get,
) -> dict[str, Any]:
    """Query Jupiter Quote API v6 for a swap route."""
    params = urllib.parse.urlencode(
        {
            "inputMint": input_mint,
            "outputMint": output_mint,
            "amount": str(int(amount_raw)),
            "slippageBps": str(int(slippage_bps)),
        }
    )
    url = f"{JUPITER_QUOTE_URL}?{params}"
    data = http_get(url, 15.0)
    if not isinstance(data, dict) or "outAmount" not in data:
        raise ValueError(f"Invalid Jupiter quote response: {data}")
    return data


def simulate_paper_fill(
    mint: str,
    side: str,
    usd_notional: float,
    screen_price: float,
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_get: HttpGetFn = default_http_get,
    sol_price_usd: float = DEFAULT_SOL_PRICE_USD,
    token_decimals: int = 6,
) -> PaperFill:
    """Compute realistic paper fill using Jupiter v6 priceImpactPct + reactionDelaySec + priorityFeeSol."""
    side_upper = side.upper()
    if side_upper not in ("BUY", "SELL"):
        raise ValueError(f"Unsupported side: {side}")
    if screen_price <= 0:
        raise ValueError("screen_price must be positive")

    if side_upper == "BUY":
        input_mint, output_mint = USDC_MINT, mint
        amount_raw = max(1, int(round(usd_notional * (10**USDC_DECIMALS))))
    else:
        input_mint, output_mint = mint, USDC_MINT
        token_qty = usd_notional / screen_price
        amount_raw = max(1, int(round(token_qty * (10**token_decimals))))

    quote = fetch_quote(input_mint, output_mint, amount_raw, http_get=http_get)
    price_impact_raw = abs(float(quote.get("priceImpactPct") or 0.0))
    price_impact_pct = price_impact_raw * 100.0
    # Jupiter v6 sometimes returns priceImpactPct as a decimal string like "0.012" (1.2%)
    # or already small fraction; cap sanity if > 99%
    if price_impact_pct > 99.0:
        price_impact_pct = min(99.0, price_impact_raw)

    reaction_haircut_pct = (cfg.reactionDelaySec * ADVERSE_HAIRUT_PER_SEC_BPS) / 100.0
    total_slippage_pct = price_impact_pct + reaction_haircut_pct
    priority_fee_usd = round(cfg.priorityFeeSol * sol_price_usd, 6)

    if side_upper == "BUY":
        effective_price = screen_price * (1.0 + total_slippage_pct / 100.0)
    else:
        effective_price = max(0.0, screen_price * (1.0 - total_slippage_pct / 100.0))

    return PaperFill(
        side=side_upper,
        screen_price=screen_price,
        effective_price=effective_price,
        price_impact_pct=round(price_impact_pct, 4),
        reaction_haircut_pct=round(reaction_haircut_pct, 4),
        priority_fee_usd=priority_fee_usd,
        total_slippage_pct=round(total_slippage_pct, 4),
        out_amount_raw=int(quote.get("outAmount") or 0),
    )
