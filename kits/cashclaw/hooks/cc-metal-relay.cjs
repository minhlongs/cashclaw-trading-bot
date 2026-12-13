#!/usr/bin/env node
/**
 * cc-metal-relay.cjs — CashClaw Metal Kit (issue #88).
 *
 * PreToolUse(Bash) guard that relays ALL Metal-plane operations through the
 * `cashclaw-metal` CLI, protecting:
 *   - the shared ~20.5 GB llama resident on :8090 (attach-or-boot ownership
 *     lockfile — a second llama would OOM the 64 GB M1 Max, and killing
 *     PolyKit's llama out-of-band breaks the shared plane),
 *   - the workerd process-group contract (wrangler dev / opennextjs-cloudflare
 *     preview spawn a workerd grandchild that survives naive SIGTERM and gets
 *     orphaned on :8787 — local-app-runner.mjs exists precisely for this).
 *
 * Exit 2 = block (stderr is fed back to the model). Exit 0 = allow.
 * Zero npm dependencies; never throws (fail-open on malformed input).
 */

'use strict';

const fs = require('fs');

const RULES = [
  {
    re: /(^|[\s;|&])(\.\/|~\/|\S*\/)?llama-server\b/,
    why: 'Never launch llama-server directly. Use `cashclaw-metal start` — it attaches to the shared :8090 backend when PolyKit owns it (ownership lockfile) or boots one only when nothing is running. A second resident model would exhaust the 64 GB M1 Max.',
  },
  {
    re: /(^|[\s;|&])(\.\/|~\/|\S*\/)?llama\s+serve\b/,
    why: 'Never launch `llama serve` directly. Use `cashclaw-metal start` (attach-or-boot ownership on :8090).',
  },
  {
    re: /\b(pkill|killall)\b[^\n]*\bllama/,
    why: 'Never pkill/killall llama. Use `cashclaw-metal stop` — it kills :8090 ONLY when CashClaw booted it (ownership lockfile + PID + command match); PolyKit\'s llama must survive.',
  },
  {
    re: /\bwrangler\s+dev\b/,
    why: 'Canonical local server is `cashclaw-metal start` (opennextjs-cloudflare preview on 127.0.0.1:8787 + local Miniflare D1 + process-group management). Bare `wrangler dev` orphans workerd and skips the D1 binding contract.',
  },
  {
    re: /\bopennextjs-cloudflare\s+preview\b/,
    why: 'Do not run `opennextjs-cloudflare preview` directly — it orphans its workerd grandchild on :8787. Use `cashclaw-metal start` (local-app-runner.mjs manages the process group and health polling).',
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
  if (!payload || payload.tool_name !== 'Bash') process.exit(0);
  const command = (payload.tool_input && payload.tool_input.command) || '';
  if (!command) process.exit(0);

  const violations = RULES.filter((rule) => rule.re.test(command));
  if (violations.length === 0) process.exit(0);

  process.stderr.write(
    `[cashclaw metal-relay] BLOCKED:\n` +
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