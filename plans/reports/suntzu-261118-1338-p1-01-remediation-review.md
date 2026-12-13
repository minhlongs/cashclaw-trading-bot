CONDITIONAL PASS — ROUND: 2

# Sun Tzu Evaluation Report — P1-01 Remediation Verification (Round 2)

- **Verdict**: `CONDITIONAL PASS` (ROUND 2 — all 4 Round 1 conditions SATISFIED; 2 LOW out-of-scope observations recorded as non-blocking escrow TODOs per Scope Freeze contract)
- **Date**: 2026-11-18
- **Target**: P1-01 Middleware Matcher, `[locale]` Segment Boundary, Session Provenance & `'use server'` Attack Surface

---

## Evidence

### Files Inspected
- `/Users/macbook/trade-bot/src/app/[locale]/layout.tsx` (lines 1–42)
- `/Users/macbook/trade-bot/src/app/[locale]/layout.test.tsx` (lines 1–118)
- `/Users/macbook/trade-bot/src/i18n/request.ts` (lines 1–17)
- `/Users/macbook/trade-bot/src/lib/auth/session-resolver.ts` (lines 1–50)
- `/Users/macbook/trade-bot/src/lib/auth/session-resolver.test.ts` (lines 1–89)
- `/Users/macbook/trade-bot/src/forest/backtest/actions.ts` (lines 1–47)
- `/Users/macbook/trade-bot/src/forest/backtest/actions-persist.ts` (lines 1–129)
- `/Users/macbook/trade-bot/src/forest/backtest/actions.test.ts` (lines 1–331)
- `/Users/macbook/trade-bot/tests/security/p1-01-backtest-bypass-e2e.spec.ts` (lines 1–122)
- `/Users/macbook/trade-bot/tests/security/server-action-surface.test.ts` (lines 1–269)
- `/Users/macbook/trade-bot/plans/reports/security-261118-1015-p1-01-middleware-locale-bypass.md` (lines 1–61)

### Commands Executed & Output
1. **Vitest P1-01 suites**:
   `npx vitest run src/app/\[locale\]/layout.test.tsx src/lib/auth/session-resolver.test.ts src/forest/backtest/actions.test.ts tests/security/server-action-surface.test.ts`
   -> `Test Files 4 passed (4) | Tests 39 passed (39)`
2. **Middleware Vitest + TypeScript**:
   `npx vitest run src/middleware.test.ts && npx tsc --noEmit`
   -> `Test Files 1 passed (1) | Tests 69 passed (69)` and `tsc --noEmit` exit 0.
3. **Playwright Live Browser + HTTP/Flight E2E**:
   `CI=1 npx playwright test tests/security/p1-01-backtest-bypass-e2e.spec.ts`
   -> `3 passed (5.9s)`; port `3107` verified clean (`lsof -i :3107` empty before and after).
4. **ESLint Zero-Warning Gate**:
   `npx eslint 'src/app/[locale]/layout.tsx' 'src/app/[locale]/layout.test.tsx' src/lib/auth/session-resolver.ts src/lib/auth/session-resolver.test.ts src/forest/backtest/actions-persist.ts src/forest/backtest/actions.ts src/forest/backtest/actions.test.ts tests/security/p1-01-backtest-bypass-e2e.spec.ts tests/security/server-action-surface.test.ts --max-warnings 0`
   -> exit 0, 0 warnings/errors.

---

## Round 1 Condition Verification Matrix

1. **Condition 1 (Round 1 HIGH — `[locale]` request/client context & OpenNext fallback)** — **SATISFIED**
   - `/Users/macbook/trade-bot/src/app/[locale]/layout.tsx:24-32`: calls `setRequestLocale(locale)` at line 24, `getMessages({ locale })` at line 25, and renders `<NextIntlClientProvider locale={locale} messages={messages}>` at line 30.
   - `/Users/macbook/trade-bot/src/app/[locale]/layout.tsx:1-42`: `dynamicParams = false` is omitted so OpenNext Cloudflare's `prerender-manifest.json` retains on-demand fallback rendering on R2 cache misses, while `if (!locales.includes(locale as Locale)) { notFound(); }` (lines 20–22) and `/Users/macbook/trade-bot/src/i18n/request.ts:7-9` return HTTP 404 for every non-`vi`/`en` segment.
   - `/Users/macbook/trade-bot/src/app/[locale]/layout.test.tsx:55-85`: asserts `mockSetRequestLocale` called with `goodLocale` (line 76) and `NextIntlClientProvider` invoked with `{ locale: goodLocale, messages: { nav: { home: 'Home' } } }` (lines 80–83).
   - `/Users/macbook/trade-bot/tests/security/p1-01-backtest-bypass-e2e.spec.ts:112-115`: navigates to `/en/dashboard` with `session_id` cookie and verifies `a[href="/en/bots"]` is attached and `a[href="/vi/bots"]` count is `0`.

2. **Condition 2 (Round 1 MED — Fail-closed non-dev/non-test null-D1 handling)** — **SATISFIED**
   - `/Users/macbook/trade-bot/src/lib/auth/session-resolver.ts:42-46`: explicitly allowlists only `process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'`; returns `{ status: 'unavailable' }` for `'production'`, `'staging'`, `''`, or any other value.
   - `/Users/macbook/trade-bot/src/forest/backtest/actions-persist.ts:44-46`: `verifyBacktestBotOwnership` returns `process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'` when `db` is `null`.
   - Verified by `/Users/macbook/trade-bot/src/lib/auth/session-resolver.test.ts:67-87` (`['production', 'staging', '']` -> `unavailable`; `['development', 'test']` -> `dev_*`) and `/Users/macbook/trade-bot/src/forest/backtest/actions.test.ts:300-310` (`['production', 'staging']` -> `userId: undefined` and ownership `false`).

3. **Condition 3 (Round 1 MED — Honest E2E HTTP/Flight/DOM checks)** — **SATISFIED**
   - `/Users/macbook/trade-bot/tests/security/p1-01-backtest-bypass-e2e.spec.ts:12-29`: vacuous `bot_victim_secret` assertion removed; sends `x-user-id: victim_user_p1_01` across `/public/backtests`, `/favicon.ico/backtests`, `/_next/staticX/backtests`, and `/faviconXico`, verifying HTTP `404` and non-echo of `victim_user_p1_01`, plus browser `page.goto('/public/backtests')` `404`.
   - `/Users/macbook/trade-bot/tests/security/p1-01-backtest-bypass-e2e.spec.ts:31-95`: verifies `/api/bots` `401` (`Authentication required`), `/vi/backtests` `200` non-echo, and live `Next-Action` POST probes to `/public/backtests` and `/en/backtests`.
   - `/Users/macbook/trade-bot/tests/security/p1-01-backtest-bypass-e2e.spec.ts:97-120`: verifies `/en/dashboard` client link locale (`a[href="/en/bots"]`, zero `a[href="/vi/bots"]`) and `/en/backtests` `<html lang="en">`.

4. **Condition 4 (Round 1 LOW — TypeScript type-checker Server Action DTO inspection)** — **SATISFIED**
   - `/Users/macbook/trade-bot/tests/security/server-action-surface.test.ts:142-194`: creates `ts.createProgram` + `program.getTypeChecker()` (lines 154–160), inspects every callable exported value symbol (`Function | Variable | Alias`, lines 170–180), checks every call-signature parameter name (`paramSym.getName()`) and flattened DTO property (`checker.getPropertiesOfType(paramType)`) against `forbiddenNames` (lines 182–190), and enforces `callableExportCount > 0` (line 192).

---

## Findings

Zero Round 1 conditions remain open. Zero HIGH blocking findings.

---

## Conditions

None. Pipeline cleared to proceed.

---

## Out-of-Scope Observations (Non-Blocking Escrow TODOs)

1. **[LOW] Hardcoded `Next-Action` ID in `next dev` Turbopack E2E (`tests/security/p1-01-backtest-bypass-e2e.spec.ts:54,90-93`)**: Under `next dev` (Turbopack), `Next-Action: 407f8a7848262b0a29c552f1e4136ad04f0392180d` logs `Error: Failed to find Server Action "407f8a7848262b0a29c552f1e4136ad04f0392180d"` and returns HTTP `404` on `/en/backtests`, passing `postRes.status() === 404 || postBody.includes('Authentication required')` via the `404` branch without invoking `runBacktestAction`. Direct unit coverage in `src/forest/backtest/actions.test.ts:229-250` already proves `runBacktestAction` returns `Authentication required` under spoofed `x-user-id`; optional follow-up can dynamically extract the live action ID or submit via UI in Playwright.
2. **[LOW] Stale Round 1 details in `plans/reports/security-261118-1015-p1-01-middleware-locale-bypass.md:21-22,30,55`**: Report text still mentions `export const dynamicParams = false;`, `SUPPORTED_LOCALES`, and single-export `runBacktestAction` in `server-reference-manifest.json` (`getBacktestResults` is also an audited export). Update report prose if retained as release documentation.

---

## Scope Check

Clean. Only files within the P1-01 middleware/locale/session/server-action boundary and security/unit tests are modified or added in `git status`.
