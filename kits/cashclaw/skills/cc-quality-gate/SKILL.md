---
name: cc-quality-gate
description: "Run, interpret, and fix the trade-bot quality gate: type-check (tsc), eslint --max-warnings 0, vitest coverage thresholds, and knip dead-code detection — including the scripts/ type-check trap and coverage-floor failures."
when_to_use: "Invoke before any commit, when the gate is red, or when adding code that must satisfy the repo's quality bar."
category: quality
keywords: [quality, gate, lint, typecheck, coverage, knip, vitest, eslint]
argument-hint: "[check|fix|explain]"
metadata:
  author: cashclaw
  version: "0.1.0"
---

# CashClaw Quality Gate

```bash
cashclaw-metal gate          # = npm run quality:gate
```

The gate is four commands, all must pass:

| Step | Command | Scope |
|---|---|---|
| 1. type-check | `tsc --noEmit` | `**/*.ts` — **includes `scripts/*.ts`** |
| 2. lint | `eslint src/ --max-warnings 0` | `src/` only |
| 3. coverage | `vitest run --coverage` | `src/**` only; statements/branches/lines 90, functions 94, per-path floors |
| 4. dead code | `knip` | `src/**/*.ts(x)` per `knip.json` (entries: app routes, `src/worker.ts`, barrels) |

## The traps (learned the hard way)

1. **`scripts/*.ts` is type-checked but not linted/covered.** `tsconfig.json` includes `**/*.ts`, so `scripts/cashclaw-metal/cron-tick.ts` must type-check even though knip/coverage/eslint ignore `scripts/`. When adding a script in TypeScript, run `npm run type-check` immediately.
2. **Coverage floors are per-path.** `src/tree/quantlib/**` sits at 100%. A new uncovered branch anywhere in a floored path fails the gate even if global coverage is above 90.
3. **`@types/node` is v20** — `node:sqlite` has no typings; use the `createRequire` + structural-type pattern (see `scripts/cashclaw-metal/cron-tick.ts` and `bot-lifecycle-recovery.test.ts`).
4. **Knip wants entries declared.** New barrels or route files may need `knip.json` entry updates; run `npx knip` and read the missing-entry hints.
5. **No `: any`, no `console.log` in src/** — the quality-linter hook blocks these at edit time; the gate's eslint/tsc are the backstop.

## Fix workflow (red gate)

1. Read the FIRST failing step's output in full — later steps may cascade.
2. Type errors: fix types properly (no `as any` escapes; `unknown` + narrowing, or structural interfaces for third-party shapes).
3. Lint: fix the rule violation; never add eslint-disable without a documented reason.
4. Coverage: add tests for the new code path — never lower thresholds.
5. Knip: delete truly dead code, or declare legitimate entries in `knip.json`.
6. Re-run `cashclaw-metal gate` until exit 0, then `npm test` for the full suite (3,800+ tests) before committing.

## Commit contract

- `npm test` green + gate green before commit.
- Conventional commit messages (`feat(...)`, `fix(...)`, `docs(...)`, `test(...)`, `chore(...)`).
- Small, reversible commits (repo safety rule #5).