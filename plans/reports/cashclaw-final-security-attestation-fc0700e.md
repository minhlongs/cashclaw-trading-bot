# CashClaw — Final Security Attestation (`fc0700e`)

- **Attestation Date:** 2026-11-18 (`Asia/Saigon`)
- **Repository:** `/Users/macbook/trade-bot`
- **Branch:** `fix/post-merge-svr3-hardening` (`ahead 1` of `origin/fix/post-merge-svr3-hardening`, unpushed)
- **Target Commit SHA:** `fc0700e3e19ef11509d3cc0c1a7adc2f4dda754d`
- **Parent Commit SHA:** `2987930c514667fb84d6b2423d57678f84e32682`
- **Commit Message:** `fix(security): session-bound x-user-id and EE route identity hardening`
- **Authority Exercised:** `READ / TEST / REPORT ONLY` (zero source edits, zero commits, zero push/merge/deploy, zero remote D1 operations)
- **Final Release Verdict:** **`HOLD_SECURITY_REMEDIATION`**

---

## Executive Summary

The independent security attestation closed the audit gap left by the automated commit-hook timeout notification and evaluated all 35 files in commit `fc0700e3e19ef11509d3cc0c1a7adc2f4dda754d` alongside the compiled OpenNext/workerd runtime bundle (`.open-next/worker.js` and `.open-next/middleware/handler.mjs`).

1. **Automated Hook Timeout Root-Caused (Gate 2):** `/Users/macbook/.claude/security/log.txt` confirms the timeout banner was a harness task-notification timeout, not an unreviewed failure or suppressed vulnerability. Two plugin Stop-hook LLM reviews actually completed on the `trade-bot` diff (`01:14:16` against `base=2987930c5146` and `01:16:46`) with `no vulnerabilities found`, and Gitleaks scanned `96.34 KB` in `43.3ms` with `no leaks found`.
2. **API Route & Runtime Hardening Verified:** All `/api/*` endpoints pass through `src/middleware.ts:57` (`sanitizedHeaders.delete('x-user-id')`), 7/8 EE routes enforce `requireAuthenticatedUser` (`403 AUTH_REQUIRED`) + `detectCrossWorkspaceIdor` (`403 WORKSPACE_FORBIDDEN`), Hono `worker-api-routes.ts` is unmounted in `.open-next/worker.js`, and G13/G15 permanently lock `liveTradingUnlocked: false`.
3. **Why Verdict Is `HOLD_SECURITY_REMEDIATION` (Gate 3 & Gate 4):** Independent adversarial review + orchestrator verification against the compiled OpenNext middleware bundle uncovered **1 P1 (`CRITICAL`/`HIGH`) identity-provenance bypass on Next.js Server Actions** (`P1-01`). Specifically, `src/middleware.ts:99` excludes `public/` and unanchored `favicon.ico` in `config.matcher`; in `.open-next/middleware/handler.mjs:5060,7044-7046`, requests to `/public/backtests` and `/favicon.ico/backtests` evaluate `middleMatch = false` and bypass `middleware.ts` with caller headers intact, match dynamic `src/app/[locale]/backtests/page.tsx` (`locale = "public"`), and reach `resolveBacktestSessionUser()` (`src/forest/backtest/actions-persist.ts:25-28`), which trusts `reqHeaders.get('x-user-id')` ahead of D1 `session_id` cookie verification.

Per release criteria (`READY_TO_PUSH_FEATURE_BRANCH` requires zero open P0/P1 findings in security release scope), this branch must hold for remediation of `P1-01` before pushing.

---

## 1. Commit Inventory & Pre/Post-Commit Reconciliation (Gate 1)

### Git State Verification
- `git rev-parse HEAD`: `fc0700e3e19ef11509d3cc0c1a7adc2f4dda754d`
- `git rev-parse --abbrev-ref HEAD`: `fix/post-merge-svr3-hardening`
- Upstream divergence: `ahead 1` vs `origin/fix/post-merge-svr3-hardening` (local commit only)
- Commit stats: **35 files changed** (`28 modified`, `7 added`), `+1,974 / -487` lines

### Full 35-File Manifest in `fc0700e`

| # | Status | Path | Category |
|---|--------|------|----------|
| 1 | `M` | `src/app/api/bots/route.test.ts` | Session `x-user-id` test alignment |
| 2 | `M` | `src/app/api/ee/__tests__/ee-routes.test.ts` | EE auth guard test coverage |
| 3 | `M` | `src/app/api/ee/__tests__/ee-workspace-isolation.test.ts` | Cross-workspace IDOR tests |
| 4 | `M` | `src/app/api/ee/__tests__/expanded-routes.test.ts` | Expanded EE route auth tests |
| 5 | `M` | `src/app/api/ee/alerts/route.ts` | EE identity guard + HMAC secret redaction |
| 6 | `M` | `src/app/api/ee/alpha-feed/route.ts` | EE `requireAuthenticatedUser` guard |
| 7 | `M` | `src/app/api/ee/billing/checkout/route.ts` | Session `x-user-id` presence check |
| 8 | `M` | `src/app/api/ee/billing/nowpayments-ipn/route.test.ts` | IPN GET auth + USD-peg tests |
| 9 | `M` | `src/app/api/ee/billing/nowpayments-ipn/route.ts` | IPN `GET` `requireAuthenticatedUser` guard |
| 10 | `M` | `src/app/api/ee/credits/route.ts` | EE identity guard + constant-time `ADMIN_TOKEN` |
| 11 | `M` | `src/app/api/ee/quotas/route.ts` | EE `requireAuthenticatedUser` guard |
| 12 | `M` | `src/app/api/ee/scheduler/route.ts` | EE `requireAuthenticatedUser` guard |
| 13 | `M` | `src/app/api/ee/sync/route.ts` | EE `requireAuthenticatedUser` guard |
| 14 | `M` | `src/app/api/ee/telemetry/route.ts` | EE `requireAuthenticatedUser` guard |
| 15 | `A` | `src/ee/__tests__/ee-security-hardening.test.ts` | New EE security regression suite |
| 16 | `M` | `src/ee/__tests__/runtime-seams-e2e.test.ts` | E2E seam identity alignment |
| 17 | `M` | `src/ee/__tests__/workspace-request-context.test.ts` | Tenancy provenance unit tests |
| 18 | `M` | `src/ee/alerts/__tests__/alert-webhook-secret.test.ts` | Alert secret provenance tests |
| 19 | `M` | `src/ee/billing/nowpayments-ipn.ts` | IPN signature/currency validation |
| 20 | `M` | `src/ee/tenancy/workspace-request-context.ts` | `requireAuthenticatedUser` + IDOR detection |
| 21 | `M` | `src/forest/backtest/actions.test.ts` | Backtest session ownership tests |
| 22 | `M` | `src/forest/backtest/actions.ts` | Backtest action session check |
| 23 | `A` | `src/tree/bot/bot-lifecycle-recovery.test.ts` | Durable recovery regression suite |
| 24 | `A` | `src/tree/bot/bot-lifecycle-sync-state.test.ts` | Cursor fail-closed unit suite |
| 25 | `A` | `src/tree/bot/bot-lifecycle-sync-state.ts` | Extracted durable ledger sync cursor |
| 26 | `A` | `src/tree/bot/bot-order-lifecycle-bridge.test.ts` | Order lifecycle bridge unit suite |
| 27 | `M` | `src/tree/bot/bot-order-lifecycle-bridge.ts` | Pre-ack D1 reconciliation wiring |
| 28 | `A` | `src/tree/bot/paper-adapter-price-guards.test.ts` | Market-order invalid-price guard tests |
| 29 | `M` | `src/tree/bot/paper-adapter.test.ts` | Paper adapter regression tests |
| 30 | `M` | `src/tree/bot/paper-adapter.ts` | Finite positive execution-price guard |
| 31 | `A` | `src/tree/ledger/d1-atomic-batch-builder.ts` | Extracted optimistic SQL batch builder |
| 32 | `M` | `src/tree/ledger/d1-atomic-ledger-batcher.ts` | Group-commit batcher integration |
| 33 | `M` | `src/tree/ledger/ledger-types.ts` | Ledger batch & cursor types |
| 34 | `M` | `src/tree/ledger/micro-double-entry-ledger.ts` | Double-entry ledger integration |
| 35 | `M` | `tests/risk/g7_live_bot_wiring.test.ts` | G7 risk wiring test update |

### Reconciliation of Pre-Commit vs. Post-Commit Counts
- **Initial pre-commit draft preview (28 paths) vs. committed manifest (35 paths):**
  1. `src/ee/billing/nowpayments-ipn-handler.ts` was named in the staging allowlist command, had **zero diff** against `2987930c`, and therefore produced 0 staged entries (`-1`).
  2. Four tracked test files (`src/app/api/bots/route.test.ts`, `src/app/api/ee/billing/nowpayments-ipn/route.test.ts`, `src/ee/__tests__/runtime-seams-e2e.test.ts`, `src/ee/__tests__/workspace-request-context.test.ts`) were updated for strict `x-user-id` provenance and explicitly staged (`+4`).
  3. Three extracted helper/test modules required by `d1-atomic-ledger-batcher.ts` and `bot-order-lifecycle-bridge.ts` (`src/tree/ledger/d1-atomic-batch-builder.ts`, `src/tree/bot/bot-lifecycle-sync-state.ts`, `src/tree/bot/bot-lifecycle-sync-state.test.ts`) plus `src/tree/bot/bot-lifecycle-recovery.test.ts` were explicitly staged (`+4`).
  4. `src/ee/__tests__/ee-security-hardening.test.ts` was initially omitted when `src/ee/__tests__/alert-webhook-secret.test.ts` was corrected to `src/ee/alerts/__tests__/alert-webhook-secret.test.ts` (34 staged), then immediately added in a second `git add` before `git commit` (`34 + 1 = 35`).
- **Post-commit narrative typo note:** The conversational summary after commit wrote "29 modified + 6 added" because `ee-security-hardening.test.ts` was mentioned in prose immediately afterward; `git show --name-status fc0700e` has **28 `M` + 7 `A` = 35 files**, matching the staged allowlist 1-for-1.

---

## 2. Automated Security Hook Timeout Root Cause (Gate 2)

Evidence from `/Users/macbook/.claude/security/log.txt` (7,099 lines inspected):

1. **Pre-commit secret scan succeeded:** During `git commit` (`01:12:25 +0700`), Gitleaks scanned `~96,344 bytes` in `43.3ms` and reported `no leaks found`.
2. **Plugin LLM reviews completed cleanly:**
   - Lines `6897–6917` (`2026-11-18 01:13:32` → `01:14:16`): `security_reminder_hook.py` Stop hook captured `base=2987930c5146`, reviewed changed files on `claude-opus-5-5` (`43.7s`), and logged: `LLM code review: no vulnerabilities found` / `Stop hook: no security issues found`.
   - Lines `6943–6948` (`2026-11-18 01:16:07` → `01:16:46`): Follow-up Stop hook reviewed remaining changed files (`38.5s`) and logged: `LLM code review: no vulnerabilities found`.
3. **Why the timeout notification fired:** Concurrent multi-repo sessions in the same gateway window logged upstream proxy timeouts (`[2026-11-18 01:19:29.346] Request failed, retrying in 6s: timed out` and occasional empty-body JSON parse fallbacks), causing the asynchronous background `commit` task wrapper to exceed its notification deadline before returning to the parent turn.
4. **Classification:** Infrastructure / background-notification timeout — **not** a suppressed finding from the plugin. Per attestation rules, this timeout was **not** treated as a PASS; a full independent adversarial review was executed below.

---

## 3. Independent Reviewer Identity & Methodology (Gate 3)

1. **Reviewer 1 — Isolated Adversarial Code Reviewer (`code-reviewer` subagent):** Fresh isolated context reviewing all 35 committed files, surrounding auth/session helpers (`src/middleware.ts`, `src/forest/backtest/actions-persist.ts`), Hono routes (`src/worker-api-routes.ts`, `src/forest/api/auth-guard.ts`), `wrangler.jsonc`, `.open-next/worker.js`, `.open-next/middleware/handler.mjs`, and G13/G15 gates. Ran `tsc --noEmit`, `eslint --max-warnings 0`, `knip`, and targeted Vitest suites.
2. **Reviewer 2 — Isolated Security Test Engineer (`tester` subagent):** Fresh isolated context executing a 7-scenario adversarial identity-provenance test harness (`src/__security_probe__.test.ts`, removed immediately after run) plus 7 existing security/middleware suites (`94/94` tests).
3. **Reviewer 3 — Orchestrator Direct Verification:** Independently inspected `.open-next/worker.js`, `.open-next/middleware/handler.mjs` (`lines 5060, 7034–7075`), `src/app/[locale]/layout.tsx`, `src/app/[locale]/backtests/page.tsx`, `src/forest/backtest/actions.ts`, `src/forest/backtest/actions-persist.ts`, and every `'use server'` module across `src/forest/` to validate subagent claims against compiled artifacts before accepting them.

---

## 4. Security Findings (Adversarial Review)

### P1-01 (HIGH / Release-Blocking): Unauthenticated `x-user-id` Spoofing on Next.js Server Actions via Middleware Matcher Exclusion
- **Severity:** **P1 (`HIGH` / Release Blocker)**
- **Affected Files:**
  - `/Users/macbook/trade-bot/src/middleware.ts:98-100`
  - `/Users/macbook/trade-bot/src/forest/backtest/actions-persist.ts:25-28`
  - `/Users/macbook/trade-bot/src/app/[locale]/layout.tsx:5-23`
  - `/Users/macbook/trade-bot/src/app/[locale]/backtests/page.tsx:18-28`
  - `/Users/macbook/trade-bot/src/forest/backtest/actions.ts:15-43`
- **Verified Runtime Mechanism:**
  1. `src/middleware.ts:99` configures `matcher: ['/((?!_next/static|_next/image|favicon.ico|public/).*)']`. Next.js serves `public/` assets from `/` rather than `/public/`, and `favicon.ico` in the negative lookahead is neither dot-escaped nor end-anchored (`$`).
  2. In the compiled OpenNext bundle (`.open-next/middleware/handler.mjs:5060` and `handleMiddleware` at `lines 7044-7046`), OpenNext tests incoming paths against `middleMatch` and executes `if (!hasMatch) return internalEvent;` — returning the original request **without invoking `middleware.ts`** and **without stripping `x-user-id`**.
  3. Direct Node verification against the compiled OpenNext regex confirmed:
     - `/en/backtests` → `middlewareRuns = true`
     - `/api/ee/quotas` → `middlewareRuns = true`
     - `/public/backtests` → `middlewareRuns = false`
     - `/favicon.ico/backtests` → `middlewareRuns = false`
     - `/faviconXico/backtests` → `middlewareRuns = false`
  4. `.open-next/worker.js:33-39` passes the unmodified request directly to `./server-functions/default/handler.mjs`. Because `src/app/[locale]/layout.tsx` omits `export const dynamicParams = false`, Next.js routes `/public/backtests` to `app/[locale]/backtests/page` (`locale = "public"`) and dispatches the bound `'use server'` module `src/forest/backtest/actions.ts` (`runBacktestAction`, `getBacktestResults` — confirmed as the only `'use server'` module value-imported into client components).
  5. Inside `resolveBacktestSessionUser()` (`src/forest/backtest/actions-persist.ts:25-28`), `reqHeaders.get('x-user-id')?.trim()` is trusted **before** lines `30-63` check the `session_id` cookie in D1 `user_sessions`.
- **Impact:** Cross-tenant identity spoofing on backtest Server Actions (`verifyBacktestBotOwnership` and D1 `backtest_results` read/write scoped to any victim `userId` whose `botId` is known or guessed) without a valid session. Note: `/api/*` routes are **not** affected because `/api/...` always matches `middleMatch`.
- **Required Remediation:**
  1. Delete the `reqHeaders.get('x-user-id')` short-circuit in `src/forest/backtest/actions-persist.ts:25-28` so `resolveBacktestSessionUser()` always authenticates from the `session_id` cookie against D1 `user_sessions`.
  2. Tighten `src/middleware.ts:99` matcher to `['/((?!_next/static|_next/image|favicon\\.ico$).*)']` (remove `public/`, escape dot, end-anchor `favicon.ico$`).
  3. Add `export const dynamicParams = false;` (and `notFound()` instead of `return null` on unknown locale) in `src/app/[locale]/layout.tsx`.
  4. Add regression tests covering `/public/backtests` and `/favicon.ico/backtests` in `src/middleware.test.ts` and `x-user-id`-without-cookie rejection in `src/forest/backtest/actions.test.ts`.

### M-01 (MEDIUM): Cross-Tenant Funnel Aggregation & Unbounded Isolate Memory in `/api/ee/telemetry`
- **Affected Files:** `/Users/macbook/trade-bot/src/app/api/ee/telemetry/route.ts:21-44,77-81`, `/Users/macbook/trade-bot/src/ee/telemetry/conversion-funnel.ts:50-51`, `/Users/macbook/trade-bot/src/ee/alerts/cloud-alert-dispatcher.ts:41`
- **Observation:** `GET /api/ee/telemetry` requires authentication (`requireAuthenticatedUser`), but returns `summarizeConversionFunnel(defaultFunnelSink)` aggregated across all workspaces in the Worker isolate rather than scoping by `workspaceId` or requiring `ADMIN_TOKEN`. Both `defaultFunnelSink` and `defaultAlertDeduplicator` grow without a ring-buffer/TTL eviction cap.
- **Recommendation:** Gate global funnel summary behind constant-time `ADMIN_TOKEN` or filter by `effectiveWorkspaceId`, and bound in-memory maps/arrays.

### M-02 (MEDIUM): Guard Ordering & Workspace Role Granularity in `POST /api/ee/billing/checkout`
- **Affected File:** `/Users/macbook/trade-bot/src/app/api/ee/billing/checkout/route.ts:48-102`
- **Observation:** Unlike the other 7 EE routes, `checkout` checks `req.headers.get('x-user-id')` inline at line `96` (`401`) instead of calling `requireAuthenticatedUser(req)` (`403 AUTH_REQUIRED`) at handler entry, and allows any workspace member role (e.g., `VIEWER`) to initiate a NOWPayments checkout order for a shared workspace. (Mitigated in runtime by `src/middleware.ts:69,82`, which enforces `401` before route entry.)
- **Recommendation:** Call `requireAuthenticatedUser(req)` at entry and restrict workspace checkout creation to `OWNER`/`ADMIN` memberships.

### M-03 (MEDIUM): Non-Market Limit Orders with Invalid Price (`<= 0`, `NaN`) Stored as Open in Paper Adapter
- **Affected File:** `/Users/macbook/trade-bot/src/tree/bot/paper-adapter.ts:68-78`
- **Observation:** `rejectedMarketOrder` rejects invalid execution prices when `request.type === 'market'`, but when `request.type === 'limit'` and `autoFillLimitOrders` is `false`, a limit order with `price <= 0` or `NaN` is recorded as `'open'`.
- **Recommendation:** Reject both `market` and `limit` orders when `!hasValidExecutionPrice`.

### C-01 (CONDITIONAL — Gate 5): Hono `resolveWorkerUserId` Unvalidated Header/Query Provenance (Currently Unmounted)
- **Affected Files:** `/Users/macbook/trade-bot/src/worker-api-routes.ts:24-26,46-91`, `/Users/macbook/trade-bot/wrangler.jsonc:3,44`, `/Users/macbook/trade-bot/.open-next/worker.js:1-42`
- **Verified Non-Exposure:**
  - `wrangler.jsonc:3` sets `"main": ".open-next/worker.js"`.
  - `.open-next/worker.js` contains **0** occurrences of `handleApiRequest` or `worker-api-routes`; Hono is completely unbundled and unreachable in the deployed Worker entrypoint.
  - Even inside `src/worker-api-routes.ts`, every route calling `resolveWorkerUserId(c)` (`/api/killswitch-status`, `/api/killswitch/*`, `/internal/api/bots/*`, `/api/events/*`, `/api/stats/*`) is mounted behind `authGuard()` (`src/forest/api/auth-guard.ts`), which enforces constant-time `Authorization: Bearer <ADMIN_TOKEN>` (verified via Hono runtime probe that `/internal/api/bots/*` also guards exact `/internal/api/bots`).
- **Conditional Precondition:** `resolveWorkerUserId` reads raw `c.req.header('x-user-id')` and `c.req.query('userId')` without D1 session lookup. Hono routes **must not** be exposed to end-user traffic without replacing `resolveWorkerUserId` with session-bound resolution. Additionally, note operational drift: `wrangler.jsonc:44` declares `"crons": ["*/5 * * * *"]`, while `.open-next/worker.js` exports `fetch()` without wrapping `scheduled()` from `src/worker-cron.ts`.

### L-01 (LOW): `.open-next/` Artifact Timestamp Predates `fc0700e`
- **Observation:** `.open-next/worker.js` and `.open-next/middleware/handler.mjs` on disk were built at `2026-11-17 23:50` (`GIT_COMMIT_SHA` embedded from `2987930c`), prior to commit `fc0700e` (`2026-11-18 01:12`). `npm run build:worker` must be re-run after fixing `P1-01` before any future deployment.

---

## 5. Identity Provenance Runtime & Negative-Test Evidence (Gate 4)

Executed 7 dedicated adversarial scenarios (`src/__security_probe__.test.ts`, cleaned up post-run) plus an OpenNext `middleMatch` bundle check:

| # | Adversarial Scenario | Middleware / Route Layer Result | OpenNext Bundle Layer Result | Status |
|---|----------------------|---------------------------------|------------------------------|--------|
| 1 | Spoof `x-user-id: 'spoofed-evil'` on public API (`POST /api/auth/login`) & protected API (`POST /api/bots`) | `POST /api/auth/login` → `200` with forwarded `x-user-id === null`; unauth `POST /api/bots` → `401`; auth `POST /api/bots` overwrites header with `'db-session-user'` | `/api/*` matches `middleMatch` (`true`) | **PASS** |
| 2 | Send `x-user-id: 'fake'` without `session_id` cookie (`GET /api/ee/quotas`) | `middleware.ts` returns `401 Authentication required`; forwarded `x-user-id === null` | `/api/ee/quotas` matches `middleMatch` (`true`) | **PASS** |
| 3 | Expired / revoked D1 session (`expires_at` in past or row absent on `POST /api/bots`) | `middleware.ts` returns `401 Session expired`; forwarded `x-user-id === null` | D1 `user_sessions` query enforced in `.open-next/middleware/handler.mjs` (`user_sessions` count = `1`) | **PASS** |
| 4 | Cross-workspace access (`user_a` targeting `workspaceId=ws_user_b` with zero membership) | `resolveWorkspaceTierContext` + `detectCrossWorkspaceIdor` returns `{ code: 'WORKSPACE_FORBIDDEN', status: 403 }` | Enforced across EE route handlers | **PASS** |
| 5 | Middleware matcher bypass (`/_next/static/chunk.js`, `/public/backtests`, `/favicon.ico/backtests`) | Static asset `/_next/static/chunk.js` excluded safely (`x-user-id === null` when invoked) | **FAIL (`P1-01`):** `.open-next/middleware/handler.mjs:5060,7044` skips `middleware.ts` on `/public/backtests` & `/favicon.ico/backtests`, delivering raw `x-user-id` to `[locale]/backtests` Server Actions | **FAIL (`P1-01`)** |
| 6 | Proxy/forwarded headers (`x-forwarded-for`, `x-real-ip`, `x-user-id: 'proxied'`) with valid session `'real-user'` | Forwarded `x-user-id` equals `'real-user'`, never `'proxied'` | `/api/bots` matches `middleMatch` (`true`) | **PASS** |
| 7 | Fail-closed semantics (`401` missing/expired session, `403` `AUTH_REQUIRED` / `WORKSPACE_FORBIDDEN`, `503` D1 unavailable in `NODE_ENV=production`) | Direct `requireAuthenticatedUser` without header → `403 AUTH_REQUIRED`; production null-DB session lookup → `503 Session store unavailable` | Confirmed in `src/middleware.ts:44-45,87-89` & `src/middleware.test.ts` (42 tests) | **PASS** |

---

## 6. Uncommitted Working Tree Inventory (Gate 6)

Verified via `git status --porcelain -uall` at SHA `fc0700e3e19ef11509d3cc0c1a7adc2f4dda754d` — neither item was auto-staged or committed:

1. `M AGENTS.md` — 10-line `<!-- BEGIN:nextjs-agent-rules -->` block auto-injected by `next dev`. Intentionally excluded from security commit `fc0700e`.
2. `?? plans/reports/review-261117-2342-post-merge-hardening.md` — Prior post-merge hardening review report (`1,806 bytes`). Intentionally kept outside code commits.
3. `?? plans/reports/cashclaw-final-security-attestation-fc0700e.md` — This final security attestation report.

---

## 7. G13 / G15 Live-Trading Lock Verification (Gate 7)

Live trading remains **hard-locked (`false`)** at both the TypeScript type level and runtime value level:

- `/Users/macbook/trade-bot/src/tree/paper-forward/runner-types.ts:68-69`:
  - `readonly g13Pass: boolean;`
  - `readonly liveTradingUnlocked: false;` (literal `false` type — cannot compile as `true`)
- `/Users/macbook/trade-bot/src/tree/paper-forward/tracking-error-reconciler.ts:2,121-122`:
  - `// Gate G15 invariant: liveTradingUnlocked is ALWAYS false regardless of G13 verdict.`
  - `g13Pass: verdict === 'PASS',`
  - `liveTradingUnlocked: false,`
- Zero remote D1 migrations (`0018` or otherwise) executed; zero live-trading flags altered.

---

## 8. Test & Static-Analysis Evidence at Exact SHA `fc0700e` (Gate 8)

All checks executed directly against `HEAD = fc0700e3e19ef11509d3cc0c1a7adc2f4dda754d` with zero source modifications:

| Gate | Command / Scope | Result |
|------|-----------------|--------|
| TypeScript | `npx tsc --noEmit` | **PASS** (`exit 0`, 0 errors) |
| ESLint | `npx eslint --max-warnings 0` (all `fc0700e` files) | **PASS** (0 errors, 0 warnings) |
| Knip | `npx knip` | **PASS** (clean) |
| Gitleaks | Commit-hook scan on `fc0700e` (`96.34 KB`) | **PASS** (`no leaks found`) |
| Staged-Area Vitest | `src/ee`, `src/app/api/ee`, `src/tree/ledger`, `src/tree/bot`, `src/forest/backtest`, `tests/risk/g7_live_bot_wiring.test.ts` | **PASS** (`72 files / 616 tests passed`) |
| Security & Worker Vitest | `src/middleware.test.ts`, `src/worker-api-routes.test.ts`, `tests/security/`, `src/ee/__tests__/ee-security-hardening.test.ts`, `src/app/api/killswitch-status/route.test.ts` | **PASS** (`7 files / 82 tests passed`) |
| Tenancy & Isolation Vitest | Middleware + EE isolation + IPN/IDOR regression suites | **PASS** (`7 files / 94 tests passed`) |
| Adversarial Probe | 7-scenario negative provenance probe + OpenNext `middleMatch` evaluation | `7/7` unit scenarios passed; OpenNext `middleMatch` exposed **`P1-01`** on `/public/backtests` & `/favicon.ico/backtests` |

---

## 9. Final Release Verdict & Path to Green

### Final Verdict: **`HOLD_SECURITY_REMEDIATION`**

- **Why not `BLOCKED_INCOMPLETE_REVIEW`:** The independent review, timeout root-cause analysis, OpenNext bundle inspection, and all 7 negative-test categories completed with full deterministic evidence.
- **Why not `READY_TO_PUSH_FEATURE_BRANCH`:** Finding **`P1-01`** allows unauthenticated `x-user-id` spoofing into `src/forest/backtest/actions.ts` (`runBacktestAction` / `getBacktestResults`) on the OpenNext runtime via `/public/backtests` and `/favicon.ico/backtests`.

### Minimum Remediation Required Before Re-Attestation for Push
1. In `src/forest/backtest/actions-persist.ts:25-28`, remove the `reqHeaders.get('x-user-id')` short-circuit so `resolveBacktestSessionUser()` always validates the `session_id` cookie against D1 `user_sessions`.
2. In `src/middleware.ts:99`, update `config.matcher` to `['/((?!_next/static|_next/image|favicon\\.ico$).*)']`.
3. In `src/app/[locale]/layout.tsx`, export `const dynamicParams = false` (or call `notFound()` for unsupported locales).
4. Add regression tests in `src/middleware.test.ts` and `src/forest/backtest/actions.test.ts`, rebuild `.open-next/` via `npm run build:worker`, and re-verify `middleMatch` on `/public/backtests` and `/favicon.ico/backtests` (`middlewareRuns = true`).

---

## Unresolved Questions (For Founder Decision)

1. Is the `*/5 * * * *` cron trigger in `wrangler.jsonc:44` intended to invoke `scheduled()` from `src/worker-cron.ts` in the primary OpenNext Worker (which currently exports only `fetch()`), or is cron handled by a separate Worker deployment?
2. Should `GET /api/ee/telemetry` global funnel metrics and `GET /api/ee/quotas?includeCogsMatrix=1` remain readable by any authenticated `BASIC` user, or be gated behind `ADMIN_TOKEN`?
