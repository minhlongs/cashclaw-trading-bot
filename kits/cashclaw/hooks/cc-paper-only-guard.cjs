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
 * FAIL CLOSED: unreadable stdin, malformed JSON, a missing/non-string Bash
 * command, or an unexpected exception all block (exit 2) — a guard bug must
 * never silently disable the doctrines. Zero npm dependencies.
 *
 * Escape hatch for --remote is FOUNDER-ONLY and set OUTSIDE agent sessions:
 *   env CASHCLAW_ALLOW_REMOTE=1  OR  file ~/.local/share/cashclaw-metal/allow-remote.flag
 * Any Bash command that references the flag file or the env var is itself
 * blocked, so the escape hatch cannot be self-served from inside a session.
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

// Each rule: { re, why, remoteOk? }. Tested against the NORMALIZED command
// (backslash line-continuations and raw newlines collapsed to spaces) so a
// rule cannot be bypassed by splitting a command across lines.
const RULES = [
  {
    re: /\bwrangler\b.*\br2\b/i,
    why: 'R2 is removed from this project (zero-R2 doctrine, issue #88 Phase 0). Never use `wrangler r2`.',
  },
  {
    re: /\bdb:apply:remote\b/,
    remoteOk: true,
    why: '`npm run db:apply:remote` applies migrations to the REMOTE production D1. Local doctrine: use `cashclaw-metal d1 migrate` (local Miniflare).',
  },
  {
    re: /\bwrangler\b.*--remote\b/i,
    remoteOk: true,
    why: '`--remote` targets production Cloudflare resources and is refused by the CashClaw Metal Kit (local-first doctrine). Use local Miniflare D1 / `cashclaw-metal d1 migrate`. Remote access requires the founder to enable it outside this session.',
  },
  {
    // Account reconnaissance / auth mutation: this machine holds a founder
    // wrangler OAuth session; agents must never inspect or change it.
    re: /\bwrangler\s+(login|whoami|logout)\b/i,
    why: 'Never run `wrangler login` / `wrangler whoami` / `wrangler logout`. The Cloudflare account session on this machine belongs to the founder; agents work local-first (Miniflare D1) and must not inspect or mutate the OAuth session.',
  },
  {
    // Founder-only escape hatch: never self-serviceable from inside a session.
    // Matched by PREFIX (not the full `allow-remote.flag` / `CASHCLAW_ALLOW_REMOTE`
    // literals) so brace expansion (`allow-{remote.flag}`), globs and
    // same-string concatenation (`f=allow-remote; touch $f.flag`) are caught.
    // COVERAGE (honest): this regex is defense-in-depth, NOT the boundary —
    // split-variable reconstruction (`f=allow; touch $f-remote.flag`) and
    // script-file indirection still evade command-string matching. The
    // structural backstop is cc-data-home-guard.cjs (blocks Write/Edit/
    // MultiEdit under the data home, so the flag file cannot be created or
    // the installed guards tampered with via tools).
    //
    // THREAT MODEL (honest): these PreToolUse hooks are OPERATIONAL
    // GUARDRAILS against accidents and drift — NOT an OS sandbox against a
    // hostile agent. They run under the SAME macOS UID as the free Bash
    // tool, so a determined agent can bypass them (`rm`/`node -e` against
    // the data home, split-variable command strings). The real boundary is
    // that the wrangler OAuth session AND the Cloudflare account are the
    // founder's: agent and founder share this UID, so the OAuth token is an
    // ambient credential, not an OS-isolated secret. True hostile-agent
    // isolation requires a separate macOS user (or removing the ambient
    // wrangler OAuth from the desk machine) — out of scope for #88.
    re: /allow-.?remote|CASHCLAW_ALLOW/i,
    why: 'The remote-access escape hatch (allow-remote.flag / CASHCLAW_ALLOW_REMOTE) is founder-only and must be enabled OUTSIDE agent sessions. Do not create the flag or set the env var yourself — ask the founder.',
  },
  {
    re: /(^|[\s;|&"'])(LIVE_TRADING|REAL_TRADING|REAL_ORDER|LIVE_ORDER)\w*\s*=/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Live-trading env vars are banned in this repo. Never place real orders.',
  },
  {
    // No trailing \b so camelCase variants (--liveMode) are caught too.
    re: /(^|\s)--(live|real-orders?)/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Live-trading flags are banned in this repo. Never place real orders.',
  },
  {
    re: /(^|\s)--(paper|backtest)\s*=\s*(false|0|no)\b/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Disabling paper/backtest mode via a flag is banned. Never place real orders.',
  },
  {
    re: /(^|\s)--no-(paper|backtest)\b/i,
    why: 'ADR-001: PAPER/BACKTEST ONLY. Disabling paper/backtest mode via a flag is banned. Never place real orders.',
  },
];

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stderr.write(
      '[cashclaw paper-only-guard] BLOCKED: could not read hook payload from stdin (fail closed).\n',
    );
    process.exit(2);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write(
      '[cashclaw paper-only-guard] BLOCKED: hook payload is not valid JSON (fail closed).\n',
    );
    process.exit(2);
  }
  const toolName = payload && payload.tool_name;
  if (toolName !== 'Bash') process.exit(0);
  const command = payload.tool_input ? payload.tool_input.command : undefined;
  if (command === undefined || command === null) {
    process.stderr.write(
      '[cashclaw paper-only-guard] BLOCKED: Bash tool_input.command is missing (fail closed).\n',
    );
    process.exit(2);
  }
  if (typeof command !== 'string') {
    process.stderr.write(
      '[cashclaw paper-only-guard] BLOCKED: Bash tool_input.command is not a string (fail closed).\n',
    );
    process.exit(2);
  }
  if (!command.trim()) process.exit(0);

  // Normalize: collapse backslash line-continuations and raw newlines to spaces
  // so multi-line commands cannot dodge single-line rules.
  const normalized = command.replace(/\\\r?\n/g, ' ').replace(/[\r\n]+/g, ' ');

  const allowRemote = remoteAllowed();
  const violations = RULES.filter((rule) => {
    if (rule.remoteOk && allowRemote) return false;
    return rule.re.test(normalized);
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
  process.stderr.write('[cashclaw paper-only-guard] BLOCKED: unexpected guard error (fail closed).\n');
  process.exit(2);
}