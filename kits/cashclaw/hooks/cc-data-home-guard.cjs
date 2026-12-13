#!/usr/bin/env node
/**
 * cc-data-home-guard.cjs — CashClaw Metal Kit (issue #88).
 *
 * PreToolUse(Edit|Write|MultiEdit) guard closing the non-Bash path to the
 * founder-only remote escape hatch: the Bash guard (cc-paper-only-guard.cjs)
 * blocks commands that reference allow-remote.flag / CASHCLAW_ALLOW_REMOTE,
 * but the Write tool could create the flag file directly, or edit the
 * installed hook copies under the data home to disable the guards themselves.
 *
 * Blocks ANY Edit/Write/MultiEdit whose target resolves under:
 *   - the data home  (~/.local/share/cashclaw-metal, or $CASHCLAW_DATA_HOME)
 *   - the state dir  ($CASHCLAW_STATE_DIR, when set outside the data home)
 *
 * The runtime writes pid/lock/heartbeat files through the `cashclaw-metal`
 * CLI (a Bash process), never through the Write tool, so no legitimate
 * workflow is affected. Repo-side kit files (kits/cashclaw/**) remain the
 * editable source of truth; `ak kit install` deploys them to the data home.
 *
 * Exit 2 = block (stderr is fed back to the model). Exit 0 = allow.
 * FAIL CLOSED: unreadable stdin, malformed JSON, missing/non-string file_path
 * on Edit/Write, or an unexpected exception all block (exit 2) — consistent
 * with the Bash guards. Zero npm dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function dataHome() {
  return (
    process.env.CASHCLAW_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'cashclaw-metal')
  );
}

// Filesystem-aware resolution — lexical path.resolve alone is bypassable
// via symlinks (`/tmp/link -> <data-home>/allow-remote.flag`) and a literal
// leading `~`. Expand `~`, then realpath through the deepest EXISTING
// ancestor of the path and re-append the non-existent tail. Returns null
// only when nothing on the path can be resolved (caller fails closed).
//
// IMPORTANT (two differentials, both verified on this machine):
// 1. Do NOT pre-normalize with path.resolve before realpath —
//    `path.resolve('~/link/../x')` collapses `..` lexically, while the
//    kernel resolves `..` against the REAL directory the symlink points
//    to. That differential lets `<data-home-parent>/link/../<tail>/
//    allow-remote.flag` evade a lexical comparison. Pass the raw
//    (home-expanded) path to realpathSync; path.resolve is only applied
//    to the final joined result.
// 2. Use fs.realpathSync.NATIVE, not the JS polyfill. Node's JS
//    realpathSync normalizes `..` lexically BEFORE hitting the OS, so
//    `realpathSync('<outside>/link/..')` returns the outside dir while
//    `realpathSync.native(...)` returns the symlink target's real
//    location — and writeFileSync lands the file in the target. Only the
//    native call sees what the kernel (and the write) actually does.
function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function realpathDeep(p) {
  let cur = expandHome(p);
  const tail = [];
  for (;;) {
    try {
      const resolved = fs.realpathSync.native(cur);
      const joined = tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
      return path.resolve(joined);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null; // cannot resolve at all — fail closed
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function protectedRoots() {
  const raw = [dataHome()];
  const stateDir = process.env.CASHCLAW_STATE_DIR;
  if (stateDir) raw.push(stateDir);
  const roots = [];
  for (const r of raw) {
    const resolved = realpathDeep(r);
    if (resolved) roots.push(resolved);
    // An unresolvable protected root is itself suspicious; keep the lexical
    // form so the comparison still applies rather than silently dropping it.
    else roots.push(path.resolve(expandHome(r)));
  }
  return roots;
}

// True when `target` is the root itself or lives under it (segment-aware, so
// `/foo/cashclaw-metal-evil` does NOT match `/foo/cashclaw-metal`). Both
// arguments must already be realpath-resolved.
function underRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.stderr.write(
      '[cashclaw data-home-guard] BLOCKED: could not read hook payload from stdin (fail closed).\n',
    );
    process.exit(2);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stderr.write(
      '[cashclaw data-home-guard] BLOCKED: hook payload is not valid JSON (fail closed).\n',
    );
    process.exit(2);
  }
  const toolName = payload.tool_name;
  if (toolName !== 'Write' && toolName !== 'Edit' && toolName !== 'MultiEdit') process.exit(0);
  const input = payload.tool_input || {};
  // Collect every target path this tool call would touch. Claude Code's
  // MultiEdit schema puts file_path at the TOP level of tool_input with
  // edits as [{old_string, new_string}]; some hosts may also carry a
  // per-edit file_path — check both, and fail closed only when neither
  // yields a valid path (a top-level file_path alone must NOT be rejected
  // just because individual edits lack one).
  let targets = [];
  if (toolName === 'MultiEdit') {
    if (typeof input.file_path === 'string' && input.file_path) targets.push(input.file_path);
    const edits = Array.isArray(input.edits) ? input.edits : [];
    for (const e of edits) {
      if (e && typeof e.file_path === 'string' && e.file_path) targets.push(e.file_path);
    }
    if (targets.length === 0) {
      process.stderr.write(
        '[cashclaw data-home-guard] BLOCKED: MultiEdit has no usable file_path (top-level or per-edit) (fail closed).\n',
      );
      process.exit(2);
    }
  } else {
    const filePath = input.file_path;
    if (typeof filePath !== 'string' || !filePath) {
      process.stderr.write(
        `[cashclaw data-home-guard] BLOCKED: ${toolName} tool_input.file_path is missing or not a string (fail closed).\n`,
      );
      process.exit(2);
    }
    targets = [filePath];
  }
  const roots = protectedRoots();
  for (const t of targets) {
    const resolved = realpathDeep(t);
    if (resolved === null) {
      process.stderr.write(
        `[cashclaw data-home-guard] BLOCKED: cannot resolve ${t} through the filesystem (fail closed).\n`,
      );
      process.exit(2);
    }
    if (roots.some((root) => underRoot(resolved, root))) {
      const filePath = t;
      process.stderr.write(
        '[cashclaw data-home-guard] BLOCKED:\n' +
          `  - ${resolved} (target: ${t}) is under the CashClaw data home. ` +
          'Files there are runtime state and the founder-only remote escape hatch ' +
          '(allow-remote.flag) or installed kit copies — agents must never create or ' +
          'edit them with Write/Edit. Use the repo source (kits/cashclaw/**) and the ' +
          '`cashclaw-metal` CLI; the escape hatch is founder-only and set OUTSIDE ' +
          'agent sessions.\n' +
          `Command: ${filePath.slice(0, 300)}\n`,
      );
      process.exit(2);
    }
  }
  process.exit(0);
}

try {
  main();
} catch {
  process.stderr.write(
    '[cashclaw data-home-guard] BLOCKED: unexpected guard error (fail closed).\n',
  );
  process.exit(2);
}