# CashClaw Metal Kit — Local-First M1 Max Plan

Decision record for building a local-first agent/dev/ops kit for CashClaw, modeled on
PolyKit (`~/algo-trader/scripts/polykit-metal/`) runtime DNA + AgentKit (`ak` kits) packaging DNA.
Advisory produced by kongming (deep), Founder decisions applied below.

## Founder decisions (locked)

1. **CF Free Tier stays**: remove R2/Images bindings; still `npm run deploy` to Workers Free Tier
   if compressed bundle < 3 MiB. Remote prod D1 (`cashclaw-db`) kept as-is (migrations 0017–0019 applied).
2. **Kit lives in this repo**: `kits/cashclaw/` (AgentKit content kit) + `scripts/cashclaw-metal/`
   (PolyKit-DNA runtime). No separate kits repo.
3. **24/7 overnight paper fleet**: launchd KeepAlive (`com.cashclaw.metal.plist`) with ThrottleInterval 30
   running from the immutable release symlink (`current/scripts/cashclaw-metal/cashclaw-metal.mjs supervise`);
   Mac stays awake plugged in (same posture as PolyKit desk).
4. **Terminal-only default**: `cashclaw-metal start` runs gateway (`:8093 -> :8090`) + 30s Binh Pháp paper
   daemon (`paper-bot-daemon.mjs`) + Bloomberg terminal cockpit (`hud --watch`). The local `:8787`
   OpenNext web server is strictly opt-in (`--with-app` or `CASHCLAW_WITH_APP=1`).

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
trade-bot/kits/cashclaw/               scripts/cashclaw-metal/ + immutable release:
  kit.yaml (ak kit validate)             ~/.local/share/cashclaw-metal/releases/<ver>-<sha>/
  agents/ desk|quant|auditor             ~/.local/share/cashclaw-metal/current -> releases/<ver>-<sha>
  skills/ paper-desk d1-local            ~/.local/bin/cashclaw-metal -> current/.../cashclaw-metal.mjs
           backtest quality-gate         cashclaw-metal.mjs (zero npm deps)
           risk-audit                      doctor setup start stop restart ui d1 gate bench
  commands/ cc-desk cc-gate cc-d1          status [--json --emit-telemetry] hud [--watch] seed-bots
  hooks/ hooks.json + 6 .cjs             metal-gateway.mjs  127.0.0.1:8093 -> :8090
        cc-paper-only-guard              paper-bot-daemon.mjs  30s Binh Phap v2/v3 + 20m Qwen4 advisor
        cc-context-firewall              binh-phap-db.mjs      isolated state/binh-phap.sqlite (WAL)
        cc-session-brief                 local-app-runner.mjs  :8787 opt-in (--with-app) + Miniflare D1
        cc-quality-linter                hardware-profile.mjs  (ported from PolyKit)
        cc-data-home-guard               templates/com.cashclaw.metal.plist.tmpl (points to current/)
        cc-metal-relay                   ~/.local/share/cashclaw-metal/ (0700, api-key.secret 0600,
                                                releases/, current/, claude-config/, desk-workspace/,
                                                state/binh-phap.sqlite)
```

Shared Metal plane: **attach to PolyKit's existing `llama serve :8090`** (verified running,
PID-tracked) — never spawn a second ~20.5 GB resident model on the 64 GB M1 Max.
`cashclaw-metal stop` kills ticker/gateway (and opt-in `:8787` app if running); touches `:8090` only
if CashClaw booted it (PID ownership lockfile). Standalone fallback boots `:8090` when PolyKit is stopped.

### QuantKit Parity Invariants

- **Immutable releases (`current/`)**: `install.sh` snapshots `scripts/cashclaw-metal/` and `kits/cashclaw/`
  into `${CASHCLAW_DATA_HOME}/releases/<version>-<short-sha>/`, atomically flips `current -> releases/<id>`,
  and points both `~/.local/bin/cashclaw-metal` and `com.cashclaw.metal.plist` at `current/` (zero hardcoded
  mutable repo paths in `ProgramArguments`).
- **Isolated Binh Pháp SQLite (`state/binh-phap.sqlite`)**: `paper-bot-daemon.mjs`, `seed-paper-bots.mjs`,
  and `hud/cc-top-hud.mjs` read/write `${CASHCLAW_DATA_HOME}/state/binh-phap.sqlite` (overridable via
  `CASHCLAW_BINH_PHAP_DB`) with self-initializing `CREATE TABLE IF NOT EXISTS`, WAL mode, `BEGIN IMMEDIATE`,
  and `PRAGMA busy_timeout = 3000` — completely isolated from `.wrangler/state/v3/d1/` Miniflare D1.
- **KV-Cache Static System Prefix**: `paper-bot-daemon.mjs` constructs Qwen4 `:8093` regime advisor requests
  with a 100% static `system` prompt (`REGIME_ADVISOR_SYSTEM_PROMPT`, zero timestamps/prices/counts) and
  places all dynamic market context strictly in the `user` message for maximum `llama serve --kv-unified`
  KV-cache prefix reuse.
- **QuantKit Fleet Telemetry & Doctor Checks**:
  - `cashclaw-metal doctor` probes `127.0.0.1:1080` (`cloudflared` SOCKS5 listener) and reports OK/WARN
    (non-fatal when offline), alongside `binh-phap-db`, `d1-local`, `desk-settings`, and hardware checks.
  - `paper-bot-daemon.mjs` (on heartbeat) and `cashclaw-metal status --json --emit-telemetry` atomically
    emit QuantKit-compatible telemetry to `~/.local/share/quantkit/fleet-telemetry/cashclaw.json`
    (when parent dir exists or `CASHCLAW_FLEET_TELEMETRY_FILE` is set) with `paperOnly: true`.
  - Honors global `~/.local/share/quantkit/KILL_ALL.flag` alongside local `state/pause.flag`.

## Phases

- **Phase 0 — Zero-R2 unblock**: strip `r2IncrementalCache` from `open-next.config.ts`
  (`defineCloudflareConfig({})`), remove `r2_buckets` + `images` from `wrangler.jsonc`;
  `npm run build:worker` green; deploy check vs 3 MiB cap.
- **Phase 1 — Runtime**: port `hardware-profile.mjs` + `metal-gateway.mjs`
  (`:8093 -> :8090` attach-or-boot); build `cashclaw-metal.mjs` verbs, `paper-bot-daemon.mjs`
  (30s Binh Pháp v2/v3 over isolated `state/binh-phap.sqlite` + 20m Qwen4 advisor),
  opt-in `local-app-runner.mjs` (`--with-app` on `:8787`), and immutable-release `install.sh`
  (`releases/<ver>-<sha>/` + atomic `current/` symlink + `.metadata_never_index` guards).
- **Phase 2 — Content kit**: author `kits/cashclaw/` (kit.yaml, 3 agents, 5 skills,
  3 commands, 6 zero-dep `.cjs` hooks including `cc-data-home-guard.cjs` + `hooks.json`);
  `ak kit validate kits/` exit 0; `cashclaw-metal setup` installs into isolated `CLAUDE_CONFIG_DIR`.
- **Phase 3 — Always-on + HUD + QuantKit Parity**: launchd plist pointing to `current/` (24/7 KeepAlive),
  Bloomberg terminal cockpit HUD (`hud --watch`) + statusline (`cc-statusline.sh`), `cloudflared :1080`
  doctor check, QuantKit fleet telemetry emission, and `bench` verb.

## Hard constraints

- Local D1 only for dev/test/desk: `wrangler d1 --local` / Miniflare; `--remote` refused
  unless `--allow-remote` (hook-enforced).
- ADR-001 paper-only: no live-trading flags/env (`LIVE_TRADING_ENABLED=false`); hook blocks.
- Do NOT rewrite `src/lib/db/` away from D1 (Miniflare speaks the D1 API; the repository test suite depends on it).
- Do NOT build a bespoke multi-runtime installer — delegate to `ak kit`.
- Do NOT port PolyKit fleet-OTA/watchdog/Polymarket skills — dead weight.
- Hooks in zero-dep Node `.cjs` (no Python) for local Metal sessions.
- `next dev` alone returns `null` D1 client (`src/lib/db/client.ts`); canonical local web server (when
  opted in via `--with-app`) is `opennextjs-cloudflare preview` on `:8787`.

## Done means

- [x] Phase 0: zero R2/Images references; `npm run build:worker` exit 0.
- [x] Immutable release installer (`releases/<ver>-<sha>/` + atomic `current/` symlink + launchd plist pointing to `current/`).
- [x] Isolated `state/binh-phap.sqlite` for 30s Binh Pháp paper daemon (zero writes into `.wrangler/state/v3/d1/`).
- [x] With PolyKit live on `:8090/:8091`, `cashclaw-metal start` binds `:8093` + 30s paper daemon (terminal-only default), attaches without second llama; `stop` leaves PolyKit untouched.
- [x] Standalone fallback boots/stops `:8090` cleanly.
- [x] `ak kit validate kits/` exit 0.
- [x] 6 hooks active (`cc-paper-only-guard`, `cc-data-home-guard`, `cc-metal-relay`, `cc-context-firewall`, `cc-quality-linter`, `cc-session-brief`); `cc-hook-tests.sh` 100% pass.
- [x] `cloudflared :1080` doctor check + QuantKit fleet telemetry emission + static KV-cache system prompt prefix verified by unit tests.
- [ ] Live host install + launchd 24/7 overnight verification (run post-merge by orchestrator).
