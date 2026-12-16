---
description: Operate the CashClaw local paper-trading desk (Metal stack up/down, paper bots, local model chat)
argument-hint: "[start|stop|status|run-bot|chat|diagnose]"
allowed-tools: Bash, Read, Grep, Glob
---

Operate the CashClaw local paper desk per the `cc-paper-desk` skill. Request: $ARGUMENTS

Rules for this run:
1. PAPER/BACKTEST ONLY (ADR-001) — never real orders, never `--remote`, never R2.
2. All stack operations go through `cashclaw-metal` CLI — never launch `llama-server`, `wrangler dev`, or `opennextjs-cloudflare preview` directly.
3. If the backend shows mode `attached` (PolyKit owns :8090), that is correct — do not touch it.
4. Start with `cashclaw-metal status --json` to see the current state before acting on the request.
5. Report exact command output for every verification step; never claim success without evidence.

If $ARGUMENTS is empty: run `cashclaw-metal status`, then `cashclaw-metal doctor`, and summarize stack health (gateway :8093, backend :8090, app :8787, ticker + heartbeat age) in a few lines.