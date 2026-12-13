# P1-01 Remediation & Verification Report — Middleware Matcher & `[locale]` Tenant Boundary

**Verdict**: **REMEDIATED & VERIFIED IN COMPILED OPENNEXT CLOUDFLARE WORKER (`workerd` + D1)**  
**Branch**: `fix/post-merge-svr3-hardening`  
**Date**: 2026-11-18  

## Outcome Summary

All three interacting root causes of **P1-01** (`GET/POST /public/backtests` + spoofed `x-user-id` cross-tenant read/write bypass) and an adjacent latent `'use server'` attack surface discovered during Phase 5 have been remediated with defense-in-depth across four independent layers, verified against Next.js `getMiddlewareMatchers` regex compilation, verified in the compiled `.open-next` Cloudflare Worker bundle under live `workerd` + local D1 execution, and gated by `npm run quality:gate` (758 test files, 6,392 tests passing; 94.99% statement/line, 91.45% branch, 95.57% function coverage; 0 TypeScript errors; 0 ESLint warnings; 0 Knip issues).

---

## Layer-by-Layer Changes

1. **Layer 1 — Exact Middleware Matcher (`src/middleware.ts:70`, `src/lib/auth/session-resolver.ts`)**
   - Replaced the unanchored, unescaped `'/(?!_next/static|_next/image|favicon.ico|public/).*'` matcher with `['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)']`.
   - Removed `/public/` from the middleware exclusion list (Next.js serves `public/*` from root `/`, never under `/public/*`), escaped literal `\.` in `favicon\.ico$`, and anchored `_next/static` and `_next/image` to segment boundaries (`(?:/|$)`).
   - Shared canonical D1 `user_sessions` lookup via `resolveServerSessionUser` in `src/lib/auth/session-resolver.ts`.

2. **Layer 2 — Strict `[locale]` Dynamic Segment Allowlist (`src/app/[locale]/layout.tsx:7-36`, `src/i18n/request.ts:4-16`)**
   - Enforced `if (!locales.includes(locale as (typeof locales)[number])) { notFound(); }` in `src/app/[locale]/layout.tsx` before loading messages or rendering child routes, and wired `setRequestLocale(locale)` plus explicit `<NextIntlClientProvider locale={locale} messages={messages}>` so both server and client locale trees preserve `/en` and `/vi` context while OpenNext Cloudflare retains on-demand fallback rendering on R2 cache misses.
   - Configured `src/i18n/request.ts` to resolve `await requestLocale` against `locales = ['vi', 'en']` with safe fallback to `defaultLocale = 'vi'`.

3. **Layer 3 — Zero-Trust Session Resolution & SQL Ownership Predicate in Backtest Server Actions (`src/forest/backtest/actions.ts:15-43`, `src/forest/backtest/actions-persist.ts:13-125`)**
   - Removed all `headers().get('x-user-id')` trust from `resolveBacktestSessionUser()`. Backtest SSR and Server Actions now resolve caller identity exclusively from the `session_id` cookie validated against D1 `user_sessions` via `resolveServerSessionUser()`.
   - Hardened `persistBacktestResultToD1(result, userId)` to require `userId`, verify `verifyBacktestBotOwnership(result.botId, userId)` prior to insert, and execute an ownership-guarded `INSERT INTO backtest_results (...) SELECT ... FROM bots WHERE id = ? AND user_id = ?` so cross-tenant writes are structurally impossible even under race conditions.

4. **Layer 4 — Repo-Wide `'use server'` Attack-Surface Elimination (`src/forest/settings/actions.ts`, `src/forest/dashboard/*.ts`, `tests/security/server-action-surface.test.ts`)**
   - Phase 5 repo-wide audit identified 8 internal server service modules (`src/forest/settings/actions.ts` and `src/forest/dashboard/{actions,bot-actions,bot-detail,bot-kpis,capital-snapshots,exchange-health,trade-events}.ts`) carrying misplaced `'use server'` directives while accepting caller-supplied `userId?: string` parameters. None are invoked from Client Components (Client Components only `import type` from them).
   - Removed `'use server'` from all 8 internal modules, added `import 'server-only'` across all 8 modules, and added `tests/security/server-action-surface.test.ts` (using `ts.createProgram` + `program.getTypeChecker()`) to lock all `'use server'` modules strictly to `src/forest/backtest/actions.ts` (`runBacktestAction`, `fetchBacktestHistoryAction`, `fetchBotsForBacktestAction`) with zero caller-supplied `userId`/`workspaceId`/`email` parameters or DTO fields and zero `x-user-id` reads.

---

## Live `workerd` + Local D1 Exploit Reproduction Matrix (`.open-next/worker.js`)

| Vector | Request | Spoofed Header | Cookie | Observed Result |
|---|---|---|---|---|
| **A** | `GET /public/backtests` | `x-user-id: victim_user` | none | **HTTP 404** (`hasVictimRow: false`) |
| **B** | `GET /favicon.ico/backtests` | `x-user-id: victim_user` | none | **HTTP 404** (`hasVictimRow: false`) |
| **C** | `GET /faviconXico` | `x-user-id: victim_user` | none | **HTTP 404** (`hasVictimRow: false`) |
| **D** | `GET /_next/staticX/backtests` | `x-user-id: victim_user` | none | **HTTP 404** (`hasVictimRow: false`) |
| **E** | `GET /vi/backtests` | `x-user-id: victim_user` | none | **HTTP 200** empty state (`hasVictimRow: false`) |
| **F** | `GET /en/backtests` | none | `session_id=sess_victim_valid` | **HTTP 200** renders `victim_user`'s backtest (`hasVictimRow: true`) |
| **G** | `GET /en/backtests` | `x-user-id: victim_user` | `session_id=sess_attacker_valid` | **HTTP 200** attacker view only (`hasVictimRow: false`) |
| **H** | `POST /vi/backtests` (`Next-Action`) | `x-user-id: victim_user` | none | `{"success":false,"error":"Authentication required","candlesFetched":0}` |
| **I** | `POST /public/backtests` (`Next-Action`) | `x-user-id: victim_user` | none | `{"success":false,"error":"Authentication required","candlesFetched":0}` |
| **J** | `POST /vi/backtests` (`Next-Action`) | `x-user-id: victim_user` | `session_id=sess_attacker_valid` | `{"success":false,"error":"Bot not found: bot_victim_secret","candlesFetched":0}` |
| **K** | `GET /api/bots` | `x-user-id: victim_user` | none | **HTTP 401** `Authentication required` |
| **M** | `POST /favicon.ico/backtests` (`Next-Action`) | `x-user-id: victim_user` | none | `{"success":false,"error":"Authentication required","candlesFetched":0}` |

---

## Verification Gates

- `npm run build:worker`: **PASS** — `.open-next/middleware/handler.mjs` compiled regex verified as `^(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/static(?:\/|$)|_next\/image(?:\/|$)|favicon\.ico$).*))(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`; `server-reference-manifest.json` contains only `runBacktestAction`.
- `npm run quality:gate` (`tsc --noEmit` + `eslint src/ --max-warnings 0` + `vitest run --coverage` + `knip`): **PASS** — 758/758 test files, 6,392/6,392 tests, 94.99% statements/lines, 91.45% branches, 95.57% functions.

## Unresolved Questions

None.
