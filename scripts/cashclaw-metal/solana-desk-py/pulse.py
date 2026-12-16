"""Social / on-chain pulse monitor ($0/day local Qwen4 default, opt-in xAI x_search).

- Defaults to $0/day local Qwen4 (cfg.qwenBaseUrl, timeout cfg.qwenTimeoutMs).
- On Qwen4 timeout/unavailable, fails open to 'steady' using deterministic on-chain
  velocity summary — NEVER fabricates X posts.
- Uses book.update_position_pulse() so closed positions can NEVER be resurrected.
"""

from __future__ import annotations

import datetime
import json
import time
import urllib.request
from typing import Any, Callable

try:
    from . import book, facts, grok
    from .config import DEFAULT_CONFIG, DeskConfig, load_config
    from .prompts import PULSE_PROMPT, QWEN_ONCHAIN_PULSE_PROMPT
except ImportError:  # pragma: no cover - direct script execution
    import book, facts, grok
    from config import DEFAULT_CONFIG, DeskConfig, load_config
    from prompts import PULSE_PROMPT, QWEN_ONCHAIN_PULSE_PROMPT

VALID_STATES = ("rising", "steady", "fading", "dead")


def _ask_local_qwen(
    payload: dict[str, Any],
    cfg: DeskConfig,
    http_post: Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    url = f"{cfg.qwenBaseUrl.rstrip('/')}/chat/completions"
    body = {
        "model": "qwen4",
        "temperature": 0.0,
        "messages": [
            {"role": "system", "content": QWEN_ONCHAIN_PULSE_PROMPT},
            {"role": "user", "content": json.dumps(payload)},
        ],
    }
    headers = {"Content-Type": "application/json"}
    timeout_sec = max(0.1, cfg.qwenTimeoutMs / 1000.0)
    if http_post is not None:
        resp = http_post(url, body, headers, timeout_sec)
    else:
        req = urllib.request.Request(
            url, data=json.dumps(body).encode("utf-8"), method="POST", headers=headers
        )
        with urllib.request.urlopen(req, timeout=timeout_sec) as r:
            resp = json.loads(r.read().decode("utf-8"))

    choices = resp.get("choices") or []
    content = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
    start, end = content.find("{"), content.rfind("}")
    if start == -1 or end < start:
        raise ValueError("No JSON object in Qwen4 response")
    return json.loads(content[start : end + 1])


def evaluate_pulse_for_position(
    mint: str,
    pos: dict[str, Any],
    cfg: DeskConfig = DEFAULT_CONFIG,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
    xai_ask: Callable[..., dict[str, Any]] = grok.ask,
    qwen_post: Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]] | None = None,
    use_xai: bool | None = None,
) -> dict[str, Any]:
    """Evaluate pulse for one held position. Returns dict with state, source, note."""
    should_use_xai = grok.is_xai_enabled(cfg=cfg) if use_xai is None else use_xai

    if should_use_xai:
        held = datetime.datetime.fromtimestamp(float(pos["opened"]), datetime.timezone.utc)
        res = xai_ask(
            "pulse",
            PULSE_PROMPT,
            {
                "symbol": pos["symbol"],
                "mint": mint,
                "held_since": held.strftime("%Y-%m-%d %H:%M UTC"),
                "x_read_at_entry": pos.get("x_read"),
            },
            days_back=1,
            effort="low",
            turns=1,
            cfg=cfg,
        )
        state = res.get("state") if res.get("state") in VALID_STATES else pos.get("pulse", "steady")
        return {
            "state": state,
            "source": "xai",
            "warnings": res.get("warnings") or [],
            "note": res.get("note") or "",
        }

    # $0/day default: on-chain velocity summary via local Qwen4 (fail-open to steady)
    pool = None
    try:
        pool = pool_fetcher(mint)
    except Exception:
        pool = None

    onchain_payload = {
        "symbol": pos["symbol"],
        "mint": mint,
        "buys_1h": (pool or {}).get("buys_1h"),
        "sells_1h": (pool or {}).get("sells_1h"),
        "liq_usd": (pool or {}).get("liq_usd"),
        "liq0": pos.get("liq0"),
    }
    try:
        res = _ask_local_qwen(onchain_payload, cfg=cfg, http_post=qwen_post)
        state = res.get("state") if res.get("state") in VALID_STATES else "steady"
        return {
            "state": state,
            "source": "qwen4_onchain",
            "warnings": res.get("warnings") or [],
            "note": res.get("note") or "on-chain velocity summary",
        }
    except Exception:
        # Fail-open to steady; never fabricate X posts or trigger false exits
        return {
            "state": "steady",
            "source": "onchain_fallback",
            "warnings": [],
            "note": "qwen4 unavailable; fail-open steady",
        }


def run_pulse(
    cfg: DeskConfig = DEFAULT_CONFIG,
    now_ts: float | None = None,
    pool_fetcher: Callable[[str], dict[str, Any] | None] = facts.fetch_pool,
    xai_ask: Callable[..., dict[str, Any]] = grok.ask,
    qwen_post: Callable[[str, dict[str, Any], dict[str, str], float], dict[str, Any]] | None = None,
) -> list[str]:
    """Run one pulse pass over all open positions. Returns state-change log lines."""
    ts = time.time() if now_ts is None else now_ts
    events: list[str] = []
    for mint, pos in book.load_positions(cfg).items():
        if ts - float(pos.get("last_pulse") or 0.0) < cfg.pulseEveryMin * 60.0 - 30.0:
            continue
        prev = str(pos.get("pulse") or "unread")
        try:
            result = evaluate_pulse_for_position(
                mint,
                pos,
                cfg=cfg,
                pool_fetcher=pool_fetcher,
                xai_ask=xai_ask,
                qwen_post=qwen_post,
            )
        except Exception as exc:
            events.append(f"{pos['symbol']}: pulse failed ({exc}), keeping {prev}")
            continue

        state = result["state"]
        updated = book.update_position_pulse(mint, state, last_pulse=ts, cfg=cfg)
        if updated and state != prev:
            warn = "; ".join(result.get("warnings") or []) or "no warnings"
            events.append(f"{pos['symbol']}: pulse {prev} -> {state} [{result['source']}] | {warn}")
    return events


if __name__ == "__main__":
    cfg = load_config()
    for line in run_pulse(cfg=cfg):
        print(line)
