#!/usr/bin/env node
/**
 * cc-context-firewall.cjs — CashClaw Metal Kit (issue #88).
 *
 * PreToolUse(Read) guard that keeps multi-megabyte binaries and generated
 * trees out of the model context:
 *   - model weights (*.gguf ~20.5 GB), SQLite DBs, archives, native binaries
 *   - node_modules/, .git/, build output (.next/, .open-next/, dist/)
 *   - Miniflare D1 state (.wrangler/state/) — query it with
 *     `cashclaw-metal d1 status` or sqlite3 via Bash instead
 *   - any single file over 2 MB (use Bash head/tail/grep for big text)
 *
 * Exit 2 = block (stderr is fed back to the model). Exit 0 = allow.
 * Zero npm dependencies; never throws (fail-open on malformed input).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const BLOCKED_EXTENSIONS = new Set([
  '.gguf', '.ggml', '.sqlite', '.sqlite3', '.db',
  '.bin', '.onnx', '.safetensors', '.pt', '.wasm', '.node',
  '.dylib', '.so', '.a',
  '.zip', '.gz', '.bz2', '.xz', '.7z', '.tar', '.dmg', '.tgz',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.mov',
]);

const BLOCKED_PATH_SEGMENTS = [
  `${path.sep}node_modules${path.sep}`,
  `${path.sep}.git${path.sep}`,
  `${path.sep}.next${path.sep}`,
  `${path.sep}.open-next${path.sep}`,
  `${path.sep}dist${path.sep}`,
  `${path.sep}.wrangler${path.sep}state${path.sep}`,
];

const MAX_BYTES = 2 * 1024 * 1024;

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
  if (!payload || payload.tool_name !== 'Read') process.exit(0);
  const filePath = (payload.tool_input && payload.tool_input.file_path) || '';
  if (!filePath) process.exit(0);

  const normalized = filePath.replace(/\\/g, '/');
  const ext = path.extname(normalized).toLowerCase();

  if (BLOCKED_EXTENSIONS.has(ext)) {
    deny(filePath, `binary/large-file extension "${ext}" is firewalled from Read`);
  }
  for (const segment of BLOCKED_PATH_SEGMENTS) {
    if (normalized.includes(segment.replace(/\//g, path.sep)) || normalized.includes(segment)) {
      deny(filePath, `path contains ${segment} (generated/dependency tree)`);
    }
  }
  try {
    const st = fs.statSync(filePath);
    if (st.isFile() && st.size > MAX_BYTES) {
      deny(filePath, `file is ${(st.size / 1024 / 1024).toFixed(1)} MB (> 2 MB Read cap) — use Bash head/tail/grep/sqlite3 for large files`);
    }
  } catch {
    // unreadable stat: allow through, Read will surface its own error
  }
  process.exit(0);
}

function deny(filePath, reason) {
  process.stderr.write(
    `[cashclaw context-firewall] BLOCKED Read of ${filePath}: ${reason}. ` +
      `Inspect it with Bash (head/tail/grep/sqlite3) or the cashclaw-metal CLI instead.\n`,
  );
  process.exit(2);
}

try {
  main();
} catch {
  process.exit(0);
}