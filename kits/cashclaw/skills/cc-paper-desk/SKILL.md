---
name: cc-paper-desk
description: "Operate the CashClaw local paper-trading desk on the M1 Max: bring the Metal stack up, run paper bots, talk to the local Qwen4 model through the gateway, and tear down cleanly."
when_to_use: "Invoke when starting/stopping the local stack, running paper bots against :8787, querying the local model via :8093, or diagnosing desk health."
category: operations
keywords: [paper, desk, metal, gateway, llama, local, cron, ticker]
argument-hint: "[start|stop|status|run-bot|chat|diagnose]"
metadata:
  author: cashclaw
  version: "0.1.0"
---

# CashClaw Paper Desk

Run the local-first paper-trading desk. PAPER/BACKTEST ONLY (ADR-001) — this skill never places real orders and never touches remote Cloudflare resources.

## Stack map

| Piece | Address | Notes |
|---|---|---|
| Gateway | http://127.0.0.1:8093 | OpenAI-compatible; Bearer = `~/.local/share/cashclaw-metal/api-key.secret` |
| Backend | 127.0.0.1:8090 | llama-server, shared with PolyKit (attach-or-boot, ownership lockfile) |
| App | http://127.0.0.1:8787 | built `.open-next/worker.js` + local Miniflare D1 |
| Ticker | in-process | real `scheduled()` every 300s vs local D1; launchd KeepAlive 24/7 |

## Procedures

### Bring up
```bash
cashclaw-metal doctor        # fix any `fail` items first
cashclaw-metal start         # backend (attach-or-boot) -> gateway :8093 -> app :8787 -> ticker
cashclaw-metal status        # all four up?
cashclaw-metal hud           # one-line summary
```
If `doctor` reports backend mode `attached`, PolyKit owns :8090 — that is normal and correct; never kill it.

### Run a paper bot
1. Ensure the stack is up (`status`).
2. Create/start the bot through the app API on :8787 (paper provider is the only execution path).
3. Let the ticker tick, or force one cycle by waiting ≤300s.
4. Verify: `cashclaw-metal d1 status` (lease rows), ticker heartbeat (`~/.local/share/cashclaw-metal/state/ticker-heartbeat.json`), app log tail.

### Chat with the local model
```bash
curl -s http://127.0.0.1:8093/v1/chat/completions \
  -H "Authorization: Bearer $(cat ~/.local/share/cashclaw-metal/api-key.secret)" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen4","messages":[{"role":"user","content":"ping"}]}'
```
Loopback only. The gateway enforces its own key; never echo the token into logs or commits.

### Tear down
```bash
cashclaw-metal stop          # ticker -> app -> gateway; :8090 only if CashClaw booted it
cashclaw-metal status        # confirm down, PolyKit untouched
```

## Failure playbook

- **Gateway 503/429**: backend busy or paused — check `state/gateway.log` tail and `~/.local/share/cashclaw-metal/state/pause.flag`.
- **App down but workerd alive on :8787**: orphan from a direct preview run — `cashclaw-metal stop` sweeps orphans via lsof; if not, kill the listener PID and restart.
- **Ticker stuck**: heartbeat older than ~10 min → `cashclaw-metal stop && cashclaw-metal start`; inspect `state/ticker.log`.
- **D1 locked**: another process holds the SQLite file — check `lsof` on the `.sqlite` path; ticker and app share it via WAL + busy_timeout.

## Hard rules

- Never `llama-server`, `wrangler dev`, or `opennextjs-cloudflare preview` directly (hooks block them; ownership + process-group reasons).
- Never `--remote`, never R2, never live-trading flags.
- After any src/ change: `npm run build:worker` then `cashclaw-metal restart` before verifying.