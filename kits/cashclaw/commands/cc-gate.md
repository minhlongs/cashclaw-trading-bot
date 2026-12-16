---
description: Run the CashClaw quality gate (type-check + eslint + vitest coverage + knip) and fix failures
argument-hint: "[check|fix]"
allowed-tools: Bash, Read, Grep, Glob, Edit, Write
---

Run the repo quality gate per the `cc-quality-gate` skill. Request: $ARGUMENTS

Procedure:
1. Run `cashclaw-metal gate` (= `npm run quality:gate`) and capture the full output.
2. If green: report the four passing steps with their key numbers (test count, coverage %) — done.
3. If red: read the FIRST failing step's output in full, fix the root cause (never lower thresholds, never eslint-disable without documented reason, never `: any` escapes), and re-run until exit 0.
4. Remember the traps: `scripts/*.ts` is type-checked (tsconfig `**/*.ts`) but outside eslint/knip/coverage; coverage floors are per-path (`src/tree/quantlib/**` = 100%); `@types/node` is v20 (no `node:sqlite` typings — use createRequire + structural types).
5. After the gate is green, run `npm test` (full suite) before any commit.
6. Report: each step's verdict, what was fixed (if anything), final test count and coverage numbers.

If $ARGUMENTS is empty or `check`: run the gate read-only and report status without fixing.