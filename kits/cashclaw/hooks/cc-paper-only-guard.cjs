#!/usr/bin/env node
/**
 * cc-paper-only-guard.cjs — CashClaw Metal Kit (issue #88).
 *
 * PreToolUse(Bash) guard enforcing the two hard doctrines of this repo:
 *   1. ADR-001 paper/backtest only — no live-trading surfaces.
 *   2. Local-first — Cloudflare paid/remote resources are refused
 *      (zero-R2 since Phase 0; `--remote` refused unless explicitly allowed).
 *
 * Exit 2 = block (stderr is fed back to the model). Exit 0 = allow.
 * Zero npm dependencies; never throws (fail-open on malformed input so a
 * hook bug can never brick a session — the doctrines are also encoded in
 * the agents, skills, and session brief).
 *
 * Escape hatch for --remote (user-controlled, never agent-set):
 *   env CASHCLAW_ALLOW_REMOTE=1  OR  file ~/.local/share/cashclaw-metal/allow-remote.flag
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function remoteAllowed() {
  if (process.env.CASHCLAW_ALLOW_REMOTE === '1') return true;
  try {
    const dataHome =
      process.env.CASHCLAW_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'cashclaw-metal');
    return fs.existsSync(path.join(dataHome, 'allow-remote.flag'));
  } catch {
    return false;
  }
}

// Each rule: { re, why }. Tested against the raw Bash command string.
const RULES = [
  {
    re: /\bwrangler\b[^\n]*\br2\b/i,
    why: 'R2 is removed from this project (zero-R2 doctrine, issue #88 Phase 0). Never use `wrangler r2`.',
  },
  {
    re: /\bdb:apply:remote\b/,
    remoteOk: true,
    why: '`npm run db:apply:remote` applies migrations to the REMOTE production D1. Local doctrine: use `cashclaw-metal d1 migrate` (local Miniflare).',
  },
  {
    re: /\bwrangler\b[^\n]*--remote\b/i,
    remoteOk: true,
    why: '`--remote` targets production Cloudflare resources and is refused by the CashClaw Metal Kit (local-first doctrine). Use local Miniflare D1 / `cashclaw-metal d1 migrate`. If the founder explicitly authorized remote access, set CASHCLAW_ALLOW_REMOTE=1 or create ~/.local/share/cashclaw-metal/allow-remote.flag.',
  },
  {
    re: /(^|[\s;|&])(LIVE_TRADING|REAL_TRADING|REAL_ORDER|LIVE_ORDER)\w*\s*=/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Live-trading env vars are banned in this repo. Never place real orders.',
  },
  {
    re: /(^|\s)--(live|live-trading|real-orders?)\b/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Live-trading flags are banned in this repo. Never place real orders.',
  },
];

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.exit(0);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const toolName = payload && payload.tool_name;
  if (toolName !== 'Bash') process.exit(0);
  const command = (payload.tool_input && payload.tool_input.command) || '';
  if (!command) process.exit(0);

  const allowRemote = remoteAllowed();
  const violations = RULES.filter((rule) => {
    if (rule.remoteOk && allowRemote) return false;
    return rule.re.test(command);
  });

  if (violations.length === 0) process.exit(0);

  process.stderr.write(
    `[cashclaw paper-only-guard] BLOCKED:\n` +
      violations.map((v) => `  - ${v.why}`).join('\n') +
      `\nCommand: ${command.slice(0, 300)}\n`,
  );
  process.exit(2);
}

try {
  main();
} catch {
  process.exit(0);
}