# CashClaw Metal Kit — Local-First M1 Max Plan

Decision record for building a local-first agent/dev/ops kit for CashClaw, modeled on
PolyKit (`~/algo-trader/scripts/polykit-metal/`) runtime DNA + AgentKit (`ak` kits) packaging DNA.
Advisory produced by kongming (deep), Founder decisions applied below.

## Founder decisions (locked)

1. **CF Free Tier stays**: remove R2/Images bindings; still `npm run deploy` to Workers Free Tier
   if compressed bundle < 3 MiB. Remote prod D1 (`cashclaw-db`) kept as-is (migrations 0017–0019 applied).
2. **Kit lives in this repo**: `kits/cashclaw/` (AgentKit content kit) + `scripts/cashclaw-metal/`
   (PolyKit-DNA runtime). No separate kits repo.
3. **Cron 24/7 overnight**: launchd KeepAlive (`com.cashclaw.metal.plist`) with ThrottleInterval 30;
   Mac stays awake plugged in (same posture as PolyKit desk).

## Cost reality (why)

| Service | State | Action | Cost |
|---|---|---|---|
| R2 `cashclaw-opennext-cache` | declared, **0 callers in src/** (no ISR, no unstable_cache — verified) | delete binding + `r2IncrementalCache` override | $0 |
| CF Images `IMAGES` | declared, `next.config.mjs` sets `unoptimized: true` | delete binding | $0 |
| Remote D1 | 1 prod DB, account at 39-DB free cap | freeze count; all dev/test via local Miniflare D1 | $0 |
| Workers Free | 100k req/day, 3 MiB bundle cap | keep; verify bundle size on deploy | $0 |

## Architecture (two layers)

```
[LAYER 1: AgentKit content kit]        [LAYER 2: CashClaw Metal runtime]
trade-bot/kits/cashclaw/               scripts/cashclaw-metal/ + ~/.local/bin/cashclaw-metal
  kit.yaml (ak kit validate)             cashclaw-metal.mjs (zero npm deps)
  agents/ desk|quant|auditor             doctor setup start stop restart ui d1 gate bench status hud
  skills/ paper-desk d1-local            metal-gateway.mjs  127.0.0.1:8093 -> :8090
           backtest quality-gate         local-app-runner.mjs  :8787 (opennext preview + Miniflare D1)
           risk-audit                    local-cron-ticker.mjs  POST /__scheduled every 5m (launchd 24/7)
  commands/ cc-desk cc-gate cc-d1        hardware-profile.mjs (ported from PolyKit)
  hooks/ hooks.json + 5 .cjs             templates/com.cashclaw.metal.plist.tmpl
        paper-only-guard                 ~/.local/share/cashclaw-metal/ (0700, api-key.secret 0600,
        context-firewall                        claude-config/, desk-workspace/, state/)
        session-brief
        quality-linter
        metal-relay
```

Shared Metal plane: **attach to PolyKit's existing `llama serve :8090`** (verified running,
PID-tracked) — never spawn a second ~20.5 GB resident model on the 64 GB M1 Max.
`cashclaw-metal stop` kills `:8787`/ticker/`:8093` only; touches `:8090` only if CashClaw
booted it (PID ownership lockfile). Standalone fallback boots `:8090` when PolyKit is stopped.

## Phases

- **Phase 0 — Zero-R2 unblock (15 min)**: strip `r2IncrementalCache` from `open-next.config.ts`
  (`defineCloudflareConfig({})`), remove `r2_buckets` + `images` from `wrangler.jsonc`;
  `npm run build:worker` green; deploy check vs 3 MiB cap.
- **Phase 1 — Runtime (1–2 days)**: port `hardware-profile.mjs` + `metal-gateway.mjs`
  (`:8093 -> :8090` attach-or-boot); build `cashclaw-metal.mjs` verbs, `local-app-runner.mjs`
  (`:8787` + Miniflare D1 at `.wrangler/state/v3/d1/`), `local-cron-ticker.mjs`, `install.sh`
  (symlink + `.metadata_never_index` guards).
- **Phase 2 — Content kit (1 day)**: author `kits/cashclaw/` (kit.yaml, 3 agents, 5 skills,
  3 commands, 5 hooks + hooks.json); `ak kit validate kits/` exit 0; `cashclaw-metal setup`
  installs into isolated `CLAUDE_CONFIG_DIR`.
- **Phase 3 — Always-on + HUD (1 day)**: launchd plist (24/7 cron), HUD statusline
  (`:8090` owner/RSS, `:8787` health, local D1 paper PnL, cron heartbeat), `bench` verb.

## Hard constraints

- Local D1 only for dev/test/desk: `wrangler d1 --local` / Miniflare; `--remote` refused
  unless `--allow-remote` (hook-enforced).
- ADR-001 paper-only: no live-trading flags/env; hook blocks.
- Do NOT rewrite `src/lib/db/` away from D1 (Miniflare speaks the D1 API; 6,473 tests depend on it).
- Do NOT build a bespoke multi-runtime installer — delegate to `ak kit`.
- Do NOT port PolyKit fleet-OTA/watchdog/Polymarket skills — dead weight.
- Hooks in zero-dep Node `.cjs` (no Python) for local Metal sessions.
- `next dev` alone returns `null` D1 client (`src/lib/db/client.ts`); canonical local server is
  `opennextjs-cloudflare preview` on `:8787`.

## Done means

- [ ] Phase 0: zero R2/Images references; `npm run build:worker` exit 0; deploy succeeds or
      bundle-size cap documented.
- [ ] `cashclaw-metal d1 migrate` applies 0001–0019 to local Miniflare SQLite; preflight passes.
- [ ] With PolyKit live on `:8090/:8091`, `cashclaw-metal start` binds `:8093`+`:8787`, attaches
      without second llama; `stop` leaves PolyKit untouched.
- [ ] Standalone fallback boots/stops `:8090` cleanly.
- [ ] `ak kit validate kits/` exit 0.
- [ ] paper-only-guard blocks `wrangler r2`, `--remote`, live-trading env (exit 2).
- [ ] Local cron ticks `/__scheduled` on `:8787`, clean D1 CAS lease acquire+release logged.
- [ ] `npm run quality:gate` green.
- [ ] launchd plist keeps gateway+app+ticker alive across reboots; 24/7 overnight verified.