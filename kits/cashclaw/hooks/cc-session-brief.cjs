#!/usr/bin/env node
/**
 * cc-session-brief.cjs — CashClaw Metal Kit (issue #88).
 *
 * SessionStart hook: injects the CashClaw operating brief (doctrines, ports,
 * CLI verbs, D1 rules) plus a best-effort live-stack status line into the
 * session context, so every agent session starts knowing the local-first
 * contract without re-reading the governance plan.
 *
 * Emits Claude Code SessionStart JSON on stdout. Always exits 0 — a missing
 * status file or unreadable state dir degrades to "status unknown", never
 * blocks the session. Zero npm dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

function stackStatus(stateDir) {
  const parts = [];
  const gateway = readPid(path.join(stateDir, 'gateway.pid'));
  const app = readPid(path.join(stateDir, 'app.pid'));
  const ticker = readPid(path.join(stateDir, 'ticker.pid'));
  parts.push(`gateway :8093 ${gateway ? `up (pid ${gateway})` : 'down'}`);
  parts.push(`app :8787 ${app ? `up (pid ${app})` : 'down'}`);
  if (ticker) {
    let hb = '';
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, 'ticker-heartbeat.json'), 'utf8'));
      const ageMin = Math.round((Date.now() - (parsed.lastTickMs || parsed.startedAtMs || 0)) / 60000);
      hb = `, last tick ${parsed.lastStatus || '?'} ${Number.isFinite(ageMin) ? `${ageMin}m ago` : ''}, ticks=${parsed.ticks ?? '?'}`;
    } catch {
      hb = ', heartbeat unreadable';
    }
    parts.push(`ticker up (pid ${ticker})${hb}`);
  } else {
    parts.push('ticker down');
  }
  return parts.join(' | ');
}

function buildBrief() {
  const dataHome =
    process.env.CASHCLAW_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'cashclaw-metal');
  const stateDir = process.env.CASHCLAW_STATE_DIR || path.join(dataHome, 'state');

  const lines = [
    '# CashClaw Metal Kit — session brief',
    '',
    '## Doctrines (hard constraints)',
    '- ADR-001: PAPER/BACKTEST ONLY. No live orders, no live-trading flags/env, ever.',
    '- Local-first: local Miniflare D1 only for dev/test/desk. `wrangler --remote` and R2 are refused (zero-R2 since Phase 0). Remote prod D1 (`cashclaw-db`) is production-only.',
    '- Canonical local server: `cashclaw-metal start` → opennextjs-cloudflare preview on 127.0.0.1:8787. `next dev` alone returns a null D1 client.',
    '- Shared Metal plane: llama :8090 is attached-or-booted by `cashclaw-metal` (ownership lockfile). Never launch/kill llama directly; PolyKit may own :8090.',
    '',
    '## Local stack',
    '- Gateway (OpenAI-compatible chat): http://127.0.0.1:8093 — Bearer token in ~/.local/share/cashclaw-metal/api-key.secret',
    '- Backend (llama-server): 127.0.0.1:8090 (shared with PolyKit; PolyKit gateway is :8091 — do not touch)',
    '- App: http://127.0.0.1:8787 (built .open-next/worker.js + local D1 at .wrangler/state/v3/d1/)',
    '- Cron: local-cron-ticker drives the real scheduled() handler every 300s against local D1 (launchd KeepAlive 24/7)',
    '',
    '## CLI verbs',
    'cashclaw-metal {doctor, setup, start [--backend-only] [--restart], stop, restart, status [--json], hud, d1 {migrate,preflight,status}, gate, bench, ui}',
    '',
    '## Quality bar',
    '- `npm run quality:gate` (type-check + eslint --max-warnings 0 + vitest coverage + knip) must be green before commit.',
    '- No `: any` types; no console.log in src/ production code (use src/lib/logger.ts); kebab-case files.',
    '- D1 schema changes: add a migration, then `cashclaw-metal d1 migrate` + `cashclaw-metal d1 preflight`.',
    '',
    `## Stack status (best effort): ${stackStatus(stateDir)}`,
  ];
  return lines.join('\n');
}

function main() {
  let brief;
  try {
    brief = buildBrief();
  } catch {
    brief = '# CashClaw Metal Kit — session brief unavailable (hook error); follow repo CLAUDE.md and docs/governance/cashclaw-metal-kit-plan.md.';
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: brief,
      },
    }),
  );
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}