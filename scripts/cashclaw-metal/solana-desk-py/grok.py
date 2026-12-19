"""Opt-in xAI Grok client with exact cost_in_usd_ticks billing and hard daily budget cap.

- Zero external pip dependencies (uses stdlib urllib.request).
- Logs exact cost_in_usd_ticks (10B ticks = $1.00) to costs.csv.
- Enforces hard cfg.dailyXaiBudgetUsd cap BEFORE every API call.
"""

from __future__ import annotations

import datetime
import json
import urllib.request
from typing import Any, Callable

try:
    from . import book
    from .config import DEFAULT_CONFIG, DeskConfig, read_env
except ImportError:  # pragma: no cover - direct script execution
    import book
    from config import DEFAULT_CONFIG, DeskConfig, read_env

XAI_RESPONSES_URL = "https://api.x.ai/v1/responses"
USD_TICKS_PER_DOLLAR = 1e10

HttpPostFn = Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]]


class XaiBudgetExceededError(RuntimeError):
    """Raised when daily xAI spend has reached or exceeded cfg.dailyXaiBudgetUsd."""


def default_http_post(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    timeout: float = 180.0,
) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _extract_text(resp: dict[str, Any]) -> str:
    if isinstance(resp.get("output_text"), str):
        return resp["output_text"]
    chunks: list[str] = []
    for item in resp.get("output") or []:
        if item.get("type") == "message":
            for content in item.get("content") or []:
                if content.get("type") in ("output_text", "text"):
                    chunks.append(content.get("text") or "")
    return "\n".join(chunks)


def _bill_usage(job: str, usage: dict[str, Any], cfg: DeskConfig) -> float:
    ticks = usage.get("cost_in_usd_ticks") or 0
    usd = float(ticks) / USD_TICKS_PER_DOLLAR
    posts = int((usage.get("server_side_tool_usage_details") or {}).get("x_posts_fetched", 0))
    book.record_cost(job, usd, posts, cfg=cfg)
    return usd


def is_xai_enabled(cfg: DeskConfig = DEFAULT_CONFIG, api_key: str | None = None) -> bool:
    """Return True only when XAI_API_KEY is configured and today's spend is under budget."""
    key = api_key if api_key is not None else read_env("XAI_API_KEY")
    if not key:
        return False
    return book.daily_xai_spend(cfg=cfg) < cfg.dailyXaiBudgetUsd


def ask(
    job: str,
    system: str,
    payload: dict[str, Any],
    days_back: int = 2,
    effort: str = "medium",
    turns: int = 2,
    cfg: DeskConfig = DEFAULT_CONFIG,
    api_key: str | None = None,
    http_post: HttpPostFn = default_http_post,
) -> dict[str, Any]:
    """Call xAI Responses API with x_search, enforcing hard daily budget cap."""
    key = api_key if api_key is not None else read_env("XAI_API_KEY")
    if not key:
        raise RuntimeError("XAI_API_KEY is not configured")

    spent_today = book.daily_xai_spend(cfg=cfg)
    if spent_today >= cfg.dailyXaiBudgetUsd:
        raise XaiBudgetExceededError(
            f"Daily xAI budget cap reached: ${spent_today:.4f} >= ${cfg.dailyXaiBudgetUsd:.2f}"
        )

    since = (datetime.date.today() - datetime.timedelta(days=days_back)).isoformat()
    body = {
        "model": cfg.xaiModel,
        "reasoning": {"effort": effort},
        "max_turns": turns,
        "tools": [{"type": "x_search", "from_date": since}],
        "input": [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(payload)},
        ],
    }
    headers = {
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "User-Agent": "cashclaw-solana-desk/1.0",
    }
    resp = http_post(XAI_RESPONSES_URL, body, headers, 180.0)
    _bill_usage(job, resp.get("usage") or {}, cfg=cfg)

    text = _extract_text(resp)
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end < start:
        raise ValueError(f"No JSON object in xAI response: {text[:160]}")
    return json.loads(text[start : end + 1])
