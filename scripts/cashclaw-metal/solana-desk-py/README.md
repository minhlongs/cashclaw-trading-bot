# CashClaw Solana DevWatch Desk (Layer 3 — Standalone Python)

100% non-custodial, zero-pip-dependency Python 3 implementation of the Solana DevWatch desk.
Shares the exact `camelCase` config schema (`solana-guard-config.schema.json`) with the TypeScript engine.

## Architecture & Structural Fixes

1. **Zero Pip Dependencies**: Pure Python 3 stdlib (`urllib.request`, `fcntl`, `json`, `csv`, `dataclasses`, `signal`, `statistics`, `tempfile`). Optional `websockets` import with clean fallback to 15s HTTP polling.
2. **100% Non-Custodial ($0 Real Capital)**: Never reads, stores, or accepts private keys or signs transactions. `paperMode = True` by default; `paperMode = False` prints `APPROVAL NEEDED` / `SELL NOW` alerts and provides `book.py track-add` / `book.py track-close` manual helpers.
3. **Atomic Book (`book.py`)**: `fcntl.flock` + `tempfile` + `os.replace` prevents race conditions between `watch.py` and `pulse.py`. `update_position_pulse()` is a strict no-op on closed positions (zero resurrection).
4. **17 Fail-Closed Door Checks (`facts.py`)**: Deterministic RugCheck + DexScreener checks with zero LLM involvement. Filters `AMM` and `LOCKER` accounts from `topHolders`, requires `creator` wallet, and fails closed with `SKIP_MISSING_DATA` on any missing/non-numeric field.
5. **Jupiter Quote v6 Paper Fills (`jupiter.py`)**: Replaces screen-price fills with Jupiter Quote API v6 `priceImpactPct`, `priorityFeeSol`, and `reactionDelaySec` adverse slippage haircut.
6. **$0/day Default Discovery & Pulse (`scan.py`, `pulse.py`, `grok.py`)**: Defaults to $0/day DexScreener profiles/boosts + local Qwen4 on-chain pulse (fail-open to `steady`, never fabricates X posts). Opt-in xAI `x_search` logs `cost_in_usd_ticks` to `costs.csv` and enforces `dailyXaiBudgetUsd`.
7. **Continuous Watcher (`watch.py`)**: Zero blind-minute gap with graceful `SIGTERM` stop, strict causal exit priority (`dev_sold` -> `top10_exit` -> `lp_drop` -> `social_pulse` -> `price_stop` -> `time_stop`), and `post_exit_1h_return` backfill for REA evaluation.

## Usage

```bash
# Screen a single mint (paper mode by default)
python3 enter.py <SOLANA_MINT>

# Scan $0/day DexScreener Solana leads
python3 scan.py

# Run continuous watcher (SIGTERM to stop cleanly)
python3 watch.py

# Run pulse check ($0/day local Qwen4 default)
python3 pulse.py

# Print REA scorecard
python3 report.py

# Run unit tests
python3 -m pytest -v tests/test_solana_desk.py
```
