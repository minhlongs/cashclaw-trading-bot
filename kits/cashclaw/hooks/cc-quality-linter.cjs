#!/usr/bin/env node
/**
 * cc-quality-linter.cjs — CashClaw Metal Kit (issue #88).
 *
 * PreToolUse(Edit|Write|MultiEdit) guard enforcing the repo code standards on
 * src/** production code (tests exempt):
 *   - no `: any` TypeScript annotations
 *   - no console.log (use the src/lib/logger.ts utility)
 *
 * Diff-based: a violation is only blocked when the edit INTRODUCES one the
 * file/region did not already contain (count(new) > count(old)). This keeps
 * legitimate edits to files that already contain such patterns (e.g. the
 * logger utility itself, or a test fixture string) working, while new
 * violations are caught before the write lands.
 *
 * Escape hatch: content containing the marker `cc-lint:allow` skips the check.
 * Exit 2 = block (stderr is fed back to the model). Exit 0 = allow.
 * Zero npm dependencies; never throws (fail-open on malformed input).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ANY_RE = /:\s*any\b/;
const CONSOLE_LOG_RE = /console\.log\s*\(/;
const ALLOW_MARKER = 'cc-lint:allow';

// The logger utility is the sanctioned console.log location in src/.
const CONSOLE_LOG_EXEMPT = new Set(['src/lib/logger.ts']);

function isSrcProductionFile(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  if (!/(^|\/)src\//.test(normalized)) return false;
  if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(normalized)) return false;
  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(normalized)) return false;
  if (normalized.includes('/__tests__/') || normalized.includes('/__mocks__/')) return false;
  return true;
}

function isConsoleLogExempt(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  for (const exempt of CONSOLE_LOG_EXEMPT) {
    if (normalized === exempt || normalized.endsWith(`/${exempt}`)) return true;
  }
  return false;
}

// Count violations on non-comment lines (prose like "contract: any fetch"
// in comments must not trip the :any rule). The logger utility is exempt
// from the console.log rule — it is the sanctioned sink.
function countViolations(text, filePath) {
  const consoleExempt = isConsoleLogExempt(filePath);
  let anyCount = 0;
  let consoleCount = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('*/')) {
      continue;
    }
    if (ANY_RE.test(line)) anyCount += 1;
    if (!consoleExempt && CONSOLE_LOG_RE.test(line)) consoleCount += 1;
  }
  return { anyCount, consoleCount };
}

function summarize(v) {
  const parts = [];
  if (v.anyCount > 0) parts.push(`${v.anyCount} line(s) with ": any"`);
  if (v.consoleCount > 0) parts.push(`${v.consoleCount} line(s) with console.log`);
  return parts.join(', ');
}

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
  if (!payload) process.exit(0);
  const toolName = payload.tool_name;
  if (toolName !== 'Edit' && toolName !== 'Write' && toolName !== 'MultiEdit') process.exit(0);
  const input = payload.tool_input || {};
  const filePath = input.file_path || '';
  if (!filePath || !isSrcProductionFile(filePath)) process.exit(0);

  // Collect the new text and the old text this edit replaces.
  let newText = '';
  let oldText = '';
  if (toolName === 'Write') {
    newText = input.content || '';
    try {
      oldText = fs.readFileSync(filePath, 'utf8');
    } catch {
      oldText = '';
    }
  } else if (toolName === 'Edit') {
    newText = input.new_string || '';
    oldText = input.old_string || '';
  } else {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    newText = edits.map((e) => e.new_string || '').join('\n');
    oldText = edits.map((e) => e.old_string || '').join('\n');
  }

  if (newText.includes(ALLOW_MARKER)) process.exit(0);

  const before = countViolations(oldText, filePath);
  const after = countViolations(newText, filePath);
  const introducedAny = after.anyCount - before.anyCount;
  const introducedConsole = after.consoleCount - before.consoleCount;
  if (introducedAny <= 0 && introducedConsole <= 0) process.exit(0);

  const problems = [];
  if (introducedAny > 0) problems.push(`introduces ${introducedAny} new ": any" annotation line(s)`);
  if (introducedConsole > 0) problems.push(`introduces ${introducedConsole} new console.log line(s)`);

  process.stderr.write(
    `[cashclaw quality-linter] BLOCKED edit of ${path.basename(filePath)}: ${problems.join(' and ')}.\n` +
      `Repo standards: no ": any" types (use proper types or unknown + narrowing); no console.log in src/ production code (use the logger utility from src/lib/logger.ts). ` +
      `Tests and the logger utility itself are exempt; add the marker "cc-lint:allow" to the content only for a justified exception.\n`,
  );
  process.exit(2);
}

try {
  main();
} catch {
  process.exit(0);
}