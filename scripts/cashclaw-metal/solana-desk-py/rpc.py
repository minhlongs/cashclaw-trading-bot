"""Solana JSON-RPC wallet watcher with exponential backoff and rate-limit warnings.

- getTokenAccountsByOwner for dev wallet balance.
- getMultipleAccounts (1 batched RPC call for top-10; None account = sold/closed = 0.0).
- Exponential backoff on HTTP 429 / transient errors; logs degraded status instead of silent drops.
- Warns if using public api.mainnet-beta.solana.com with > 2 open positions.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.request
from typing import Any, Callable

try:
    from .config import DEFAULT_CONFIG, PUBLIC_SOLANA_RPC, DeskConfig
except ImportError:  # pragma: no cover - direct script execution
    from config import DEFAULT_CONFIG, PUBLIC_SOLANA_RPC, DeskConfig

logger = logging.getLogger("solana_desk.rpc")

HttpPostFn = Callable[[str, dict[str, Any], float], dict[str, Any]]
SleepFn = Callable[[float], None]


class RpcRateLimitError(RuntimeError):
    """Raised when Solana RPC returns HTTP 429."""


class RpcDegradedError(RuntimeError):
    """Raised when Solana RPC fails after exhausting retries."""


def default_http_post(url: str, payload: dict[str, Any], timeout: float = 15.0) -> dict[str, Any]:
    """Stdlib JSON-RPC HTTP POST."""
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "cashclaw-solana-desk/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            raise RpcRateLimitError(f"HTTP 429 Too Many Requests from {url}") from exc
        raise


def warn_if_public_rpc_overloaded(open_positions_count: int, cfg: DeskConfig = DEFAULT_CONFIG) -> str | None:
    """Emit and return a warning if using public mainnet-beta RPC with > 2 open positions."""
    if open_positions_count > 2 and PUBLIC_SOLANA_RPC in cfg.rpcUrl:
        msg = (
            f"RPC rate-limit warning: holding {open_positions_count} open positions on public "
            f"{PUBLIC_SOLANA_RPC}. Configure a dedicated RPC_URL to avoid 429 throttling."
        )
        logger.warning(msg)
        return msg
    return None


def rpc_call(
    method: str,
    params: list[Any],
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_post: HttpPostFn = default_http_post,
    sleep_fn: SleepFn = time.sleep,
    max_retries: int = 3,
    base_backoff_sec: float = 0.5,
) -> Any:
    """Execute a Solana JSON-RPC call with exponential backoff on 429 / transient errors."""
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    last_exc: Exception | None = None

    for attempt in range(max_retries + 1):
        try:
            data = http_post(cfg.rpcUrl, payload, 15.0)
            if "error" in data:
                err_msg = (data.get("error") or {}).get("message", str(data["error"]))
                raise RuntimeError(f"{method}: {err_msg}")
            return data["result"]
        except (RpcRateLimitError, urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt < max_retries:
                delay = base_backoff_sec * (2**attempt)
                logger.warning(
                    "RPC %s degraded (attempt %d/%d): %s; retrying in %.2fs",
                    method,
                    attempt + 1,
                    max_retries + 1,
                    exc,
                    delay,
                )
                sleep_fn(delay)
                continue
            logger.error("RPC %s failed after %d attempts: %s", method, max_retries + 1, exc)
            raise RpcDegradedError(f"{method} failed after {max_retries + 1} attempts: {exc}") from exc

    raise RpcDegradedError(f"{method} failed: {last_exc}")


def _extract_ui_amount(account: dict[str, Any] | None) -> float:
    if not account:
        return 0.0
    parsed = (account.get("data") or {}).get("parsed") or {}
    info = parsed.get("info") or {}
    token_amount = info.get("tokenAmount") or {}
    ui = token_amount.get("uiAmount")
    return float(ui) if ui is not None else 0.0


def wallet_balance(
    owner: str,
    mint: str,
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_post: HttpPostFn = default_http_post,
    sleep_fn: SleepFn = time.sleep,
) -> float:
    """Sum token balances across all token accounts owned by `owner` for `mint`."""
    res = rpc_call(
        "getTokenAccountsByOwner",
        [owner, {"mint": mint}, {"encoding": "jsonParsed"}],
        cfg=cfg,
        http_post=http_post,
        sleep_fn=sleep_fn,
    )
    return sum(_extract_ui_amount(item.get("account")) for item in (res.get("value") or []))


def multiple_account_balances(
    token_accounts: list[str],
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_post: HttpPostFn = default_http_post,
    sleep_fn: SleepFn = time.sleep,
) -> dict[str, float]:
    """Fetch balances for up to 10 token accounts in 1 batched RPC call.

    A closed/emptied account returns None from Solana RPC and is mapped to 0.0.
    """
    if not token_accounts:
        return {}
    res = rpc_call(
        "getMultipleAccounts",
        [token_accounts, {"encoding": "jsonParsed"}],
        cfg=cfg,
        http_post=http_post,
        sleep_fn=sleep_fn,
    )
    values = res.get("value") or []
    return {
        addr: (_extract_ui_amount(acc) if acc is not None else 0.0)
        for addr, acc in zip(token_accounts, values)
    }


def token_supply(
    mint: str,
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_post: HttpPostFn = default_http_post,
    sleep_fn: SleepFn = time.sleep,
) -> float:
    """Return total token UI supply."""
    res = rpc_call(
        "getTokenSupply",
        [mint],
        cfg=cfg,
        http_post=http_post,
        sleep_fn=sleep_fn,
    )
    ui = (res.get("value") or {}).get("uiAmount")
    return float(ui) if ui is not None else 0.0


def capture_snapshot(
    token: dict[str, Any],
    cfg: DeskConfig = DEFAULT_CONFIG,
    http_post: HttpPostFn = default_http_post,
    sleep_fn: SleepFn = time.sleep,
) -> dict[str, Any]:
    """Capture dev + top-10 balances at entry. Every watch.py tick diffs against this."""
    mint = token["mint"]
    creator = token["creator"]
    total = token_supply(mint, cfg=cfg, http_post=http_post, sleep_fn=sleep_fn)
    dev0 = wallet_balance(creator, mint, cfg=cfg, http_post=http_post, sleep_fn=sleep_fn)
    top10_accounts = token.get("top10_accounts") or []
    holders0 = (
        multiple_account_balances(top10_accounts, cfg=cfg, http_post=http_post, sleep_fn=sleep_fn)
        if top10_accounts
        else {}
    )
    return {
        "creator": creator,
        "dev0": dev0,
        "dev0_pct": round(dev0 / total * 100.0, 3) if total > 0 else 0.0,
        "holders0": holders0,
    }
