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
 * FAIL CLOSED: unreadable stdin, malformed JSON, a missing/non-string Bash
 * command, or an unexpected exception all block (exit 2) — a guard bug must
 * never silently disable the relay doctrine. Zero npm dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Known llama pids from CashClaw state files (booted backend). A bare
// `kill <pid>` targeting one of these is blocked — use `cashclaw-metal stop`.
function knownLlamaPids() {
  const pids = new Set();
  const dataHome =
    process.env.CASHCLAW_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'cashclaw-metal');
  const stateDir = process.env.CASHCLAW_STATE_DIR || path.join(dataHome, 'state');
  try {
    const ownership = JSON.parse(fs.readFileSync(path.join(stateDir, 'llama-ownership.json'), 'utf8'));
    if (Number.isInteger(ownership?.pid) && ownership.pid > 0) pids.add(ownership.pid);
  } catch {
    // ignore
  }
  try {
    const pid = Number(fs.readFileSync(path.join(stateDir, 'llama.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  } catch {
    // ignore
  }
  return pids;
}

// Resolve a pid's command line and check whether it is a llama process.
// Covers `kill -9 <pid>` targeting PolyKit's shared llama, whose pid is not
// in CashClaw state files. ps failure or a dead pid resolves to false (allow).
function pidIsLlama(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /llama/i.test(out);
  } catch {
    return false;
  }
}

// Each rule: { re, why }. Tested against the NORMALIZED command (backslash
// line-continuations and raw newlines collapsed to spaces) so a rule cannot be
// bypassed by splitting a command across lines.
const RULES = [
  {
    // Quote-aware prefix class: catches `bash -c "llama-server ..."` too.
    re: /(^|[\s;|&"'])(\.\/|~\/|\S*\/)?llama-server\b/,
    why: 'Never launch llama-server directly. Use `cashclaw-metal start` — it attaches to the shared :8090 backend when PolyKit owns it (ownership lockfile) or boots one only when nothing is running. A second resident model would exhaust the 64 GB M1 Max.',
  },
  {
    re: /(^|[\s;|&"'])(\.\/|~\/|\S*\/)?llama\s+serve\b/,
    why: 'Never launch `llama serve` directly. Use `cashclaw-metal start` (attach-or-boot ownership on :8090).',
  },
  {
    re: /\b(pkill|killall)\b.*\bllama/i,
    why: "Never pkill/killall llama. Use `cashclaw-metal stop` — it kills :8090 ONLY when CashClaw booted it (ownership lockfile + PID + command match); PolyKit's llama must survive.",
  },
  {
    re: /\bkill\b.*\bllama/i,
    why: 'Never kill the llama backend with bare `kill` (including `kill $(pgrep -f llama-server)`). Use `cashclaw-metal stop` — it kills :8090 ONLY when CashClaw booted it; PolyKit\'s llama must survive.',
  },
  {
    re: /\bkill\b.*:8090\b/,
    why: 'Never kill whatever listens on :8090 with bare `kill` (e.g. `kill $(lsof -ti :8090)`). Use `cashclaw-metal stop` — it kills :8090 ONLY when CashClaw booted it; PolyKit\'s shared llama must survive.',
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
    process.stderr.write(
      '[cashclaw metal-relay] BLOCKED: could not read hook payload from stdin (fail closed).\n',
    );
    process.exit(2);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write(
      '[cashclaw metal-relay] BLOCKED: hook payload is not valid JSON (fail closed).\n',
    );
    process.exit(2);
  }
  if (!payload || payload.tool_name !== 'Bash') process.exit(0);
  const command = payload.tool_input ? payload.tool_input.command : undefined;
  if (command === undefined || command === null) {
    process.stderr.write(
      '[cashclaw metal-relay] BLOCKED: Bash tool_input.command is missing (fail closed).\n',
    );
    process.exit(2);
  }
  if (typeof command !== 'string') {
    process.stderr.write(
      '[cashclaw metal-relay] BLOCKED: Bash tool_input.command is not a string (fail closed).\n',
    );
    process.exit(2);
  }
  if (!command.trim()) process.exit(0);

  // Normalize: collapse backslash line-continuations and raw newlines to spaces.
  const normalized = command.replace(/\\\r?\n/g, ' ').replace(/[\r\n]+/g, ' ');

  const violations = RULES.filter((rule) => rule.re.test(normalized));

  // Dynamic rule: bare `kill <pid>` where the pid resolves to a llama process
  // (CashClaw-booted per state files, or PolyKit's shared llama per `ps`).
  if (violations.length === 0 && /\bkill\b/.test(normalized)) {
    const pids = knownLlamaPids();
    // Lookarounds so separators are not consumed — `kill -9 32972` must yield
    // BOTH pids (9 and 32972); a consuming group would eat the space after -9
    // and skip the real pid.
    const numeric = [...normalized.matchAll(/(?<=\D|^)(\d{1,7})(?=\D|$)/g)].map((m) => Number(m[1]));
    const hit = numeric.find((pid) => pids.has(pid) || pidIsLlama(pid));
    if (hit) {
      violations.push({
        why: `Never kill pid ${hit} (a llama backend process) with bare \`kill\`. Use \`cashclaw-metal stop\` — it kills :8090 ONLY under the ownership lockfile; PolyKit's shared llama must survive.`,
      });
    }
  }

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
  process.stderr.write('[cashclaw metal-relay] BLOCKED: unexpected guard error (fail closed).\n');
  process.exit(2);
}