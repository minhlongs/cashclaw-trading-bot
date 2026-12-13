# P1-01 Remediation — 4-Gate Security Verification Report

- **Date:** 2026-11-18
- **Branch:** `fix/post-merge-svr3-hardening`
- **Scope:** P1-01 Middleware Matcher Bypass, `[locale]` Segment Validation, Server Action Identity Provenance, and Client/Server Boundary Hardening

## Executive Summary

All four verification gates and Round 2 adversarial review checks passed with zero errors, zero warnings, and zero unauthenticated or cross-tenant execution paths. During adversarial review and live `workerd` verification, four edge cases were identified and remediated before completion:

1. **Client & Server Locale Context (`src/app/[locale]/layout.tsx`)**: Added `setRequestLocale(locale)` and explicit `locale={locale}` on `<NextIntlClientProvider locale={locale} messages={messages}>`, and removed `dynamicParams = false` so OpenNext Cloudflare retains on-demand fallback rendering on R2 cache misses while `notFound()` still returns HTTP `404` for every non-`vi`/`en` segment. Verified in both Chromium (`next dev`) and `workerd` (`wrangler dev`) that `/en/dashboard` renders `href="/en/bots"` and zero `/vi/bots` links.
2. **Fail-Closed D1 Availability Guard (`src/lib/auth/session-resolver.ts`, `src/forest/backtest/actions-persist.ts`)**: Replaced `NODE_ENV !== 'production'` checks with explicit `NODE_ENV === 'development' || NODE_ENV === 'test'` allowlists so non-production Worker environments such as `staging` or unset `NODE_ENV` fail closed when D1 is unavailable.
3. **Honest Live E2E & Flight Probes (`tests/security/p1-01-backtest-bypass-e2e.spec.ts`)**: Replaced vacuous `next dev` assertions with real HTTP `404` checks, forged `Next-Action` Flight `POST` probes on `/public/backtests` and `/en/backtests`, and Chromium DOM assertions confirming `/en/dashboard` renders `/en/bots` links.
4. **TypeScript Type-Checker AST Surface Audit (`tests/security/server-action-surface.test.ts`)**: Upgraded parameter inspection from regex matching to `ts.createProgram` + `program.getTypeChecker()`, verifying every callable exported value symbol, its call signature parameters, and all resolved parameter DTO properties (`BacktestRunInput`) across imports.

## Gate Results

| Gate | Command / Runtime | Result |
|---|---|---|
| **Gate 1 — Static, Lint, Dead-Code & Unit/AST Suites** | `npm run type-check`, `eslint --max-warnings 0`, `npx knip`, `npx vitest run` | **PASS** — `0` TS errors, `0` ESLint warnings, `0` Knip issues, **758/758** test files (**6,398/6,398** tests) passed |
| **Gate 2 — Real Browser E2E (`Playwright` + `next dev`)** | `npx playwright test` | **PASS** — **7/7** Chromium specs passed (`g11_tenant_e2e.spec.ts` + `p1-01-backtest-bypass-e2e.spec.ts`) |
| **Gate 3 — Production Worker Bundle (`OpenNext` + `workerd` + D1)** | `npm run build:worker` + isolated `wrangler dev --local` + seeded D1 | **PASS** — `/public/backtests`, `/public/dashboard`, `/favicon.ico/backtests`, `/_next/staticX/backtests` all returned `404`; `/api/bots` spoofed `x-user-id` returned `401`; `/en/dashboard` returned `200` with `href="/en/bots"`; `/en/backtests` isolated `bot_secret_999` strictly to valid `session_id` cookie and withheld it from forged `x-user-id`; forged Flight `POST` rejected |
| **Gate 4 — Independent Adversarial Review (`@suntzu`)** | `plans/reports/suntzu-261118-1338-p1-01-remediation-review.md` | **PASS (Round 2)** — All 4 Round 1 findings verified `SATISFIED`; `0` remaining conditions; cleared to ship |

## Unresolved Questions

None. Working tree remains uncommitted per request; ready for commit/PR when authorized.
