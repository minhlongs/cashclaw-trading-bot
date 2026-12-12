# CashClaw Whole-Repo Security & Quality Gate Audit Report (2026-12-12)

- **Branch**: `audit/security-sweep-261212` (branched from `origin/main` @ `da00705`)
- **Tracking Issue**: #76
- **Scope**: Whole repository (`src/`, `scripts/`, `migrations/`, `.github/`, `docs/`, `plans/`, `artifacts/`, config)
- **Fix Threshold**: Critical & High fixed in this PR; Medium & Low recorded below and tracked as separate `ai-handle` GitHub issues.
- **Safety Invariant**: PAPER/BACKTEST ONLY preserved — zero live order paths, zero lookahead leaks, fees & slippage enforced.

## 1. Executive Summary

| Severity | Found | Fixed in PR | Deferred (`ai-handle`) |
| --- | ---: | ---: | ---: |
| Critical | 0 | 0 | 0 |
| High | 1 | 1 | 0 |
| Medium | 6 | 0 | 6 |
| Low | 5 | 0 | 5 |

## 2. Quality Gate Baseline & Post-Fix Verification

- **Baseline** (`da00705`):
  - `npm run type-check`: PASS (0 errors)
  - `npm run lint`: PASS (`eslint src/ --max-warnings 0`, 0 warnings)
  - `npx knip`: PASS (0 unused files/exports/dependencies)
  - `npx vitest run --coverage`: 765/765 test files, 6,464/6,464 tests passing; coverage 94.95% Stmts / 91.47% Branch / 95.47% Funcs / 94.95% Lines
- **Post-fix**: verified via full `npm run quality:gate` (see PR description for final numbers).

## 3. High Findings — Fixed in This PR

### [HIGH-01] Hardcoded default admin passcode committed in migration 0003, `scripts/seed-admin.ts`, and `plans/20260813-cashclaw-customer-readiness/plan.md`
- **Locations**: `migrations/0003_fix_admin_passcode_hash.sql:2-5`, `scripts/seed-admin.ts:16-17,43`, `plans/20260813-cashclaw-customer-readiness/plan.md:304`, `src/lib/auth/session-utils.ts:21-30`
- **Impact**: Any deployment that applied migrations `0001`–`0003` or seeded via `scripts/seed-admin.ts` without immediate rotation accepted full admin login via `POST /api/auth/login` using publicly committed credentials.
- **Fix applied**:
  1. `src/lib/auth/session-utils.ts`: added `isCompromisedDefaultPasscodeHash()` and fail-closed rejection inside `verifyPasscode()` so the legacy default hash is never accepted at runtime.
  2. `src/lib/auth/session-utils.test.ts`: added unit tests covering compromised-hash detection and rejection.
  3. `scripts/seed-admin.ts`: removed the hardcoded default passcode; now requires `ADMIN_PASSCODE` env var (min 12 chars, no leading/trailing whitespace) or explicit `--generate` flag using 18 random bytes (36-char hex), validates `ADMIN_EMAIL` with a strict shell-safe regex, escapes SQL strings, uses `ON CONFLICT(email) DO UPDATE` for safe rotation, prints a comment-free single-line SQL statement in `--command="..."`, and never echoes env-supplied passcodes to stdout.
  4. `migrations/0003_fix_admin_passcode_hash.sql`: redacted the legacy plaintext passcode from the SQL comment while preserving the canonical 19-migration D1 lineage (`0001`–`0019`).
  5. `plans/20260813-cashclaw-customer-readiness/plan.md:304`: redacted the legacy plaintext admin passcode to `<ADMIN_PASSCODE>`.

## 4. Medium & Low Findings — Deferred to `ai-handle` Follow-up Issues

### Medium
1. **Prototype-key lookup in `coerceBound` & missing Zod validation on `/api/bots/[id]`** (`src/forest/api/handlers/bot-config-update.ts:36-41`, `src/app/api/bots/[id]/route.ts:35-65`) — tracked in **#77**.
2. **Non-constant-time HMAC comparison & optional timestamp in NOWPayments IPN verifiers** (`src/ee/billing/nowpayments-ipn-verifier.ts:65-76,99`, `src/ee/billing/nowpayments-ipn.ts:163`) — tracked in **#78**.
3. **Cross-tenant telemetry exposure & unbounded in-memory funnel sink** (`src/app/api/ee/telemetry/route.ts:21-44`, `src/ee/telemetry/conversion-funnel.ts:85`) — tracked in **#79**.
4. **Single-round SHA-256 passcode hashing & unbounded login rate-limit Map** (`src/lib/auth/session-utils.ts:8-15`, `src/app/api/auth/login/route.ts:17-31`) — tracked in **#80**.
5. **Broad `.gitleaks.toml` directory allowlist** (`.gitleaks.toml:6-10`) — tracked in **#81**.
6. **CI workflow hardening** (`.github/workflows/ci.yml:9-15`, `.github/workflows/open-core-ci.yml:9-13,28`) — tracked in **#81**.

### Low
1. **`updateBot` dynamic column interpolation without allowlist** (`src/lib/db/repo-users-bots.ts:36-46`, `src/forest/bot/d1-persistence-bot.ts:46`) — tracked in **#82**.
2. **`validateStartCredentials` legacy `user_id IS NULL` fallback** (`src/forest/api/handlers/bot-control.ts:27-29`) — tracked in **#82**.
3. **Defense-in-depth route-level `x-user-id` fail-closed checks** (`src/app/api/bots/route.ts`, `src/app/api/bots/[id]/route.ts`, `src/app/api/metrics/route.ts`, `src/app/api/killswitch-status/route.ts`, `src/app/api/settings/route.ts`) — tracked in **#82**.
4. **Missing `.gitignore` patterns for key/cert/local DB files** (`.gitignore:14-27`: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.sqlite`, `*.db`) — tracked in **#81**.
5. **Committed raw Stitch MCP run log** (`queue/stitch-mcp-run-log.json`) — tracked in **#81**.

## 5. Verified Clean Areas & False Positives

- **Tracked secrets**: 0 tracked `.env` (other than `.env.example`), 0 `.dev.vars*`, 0 private keys/certs/SQLite DBs across 2,935 tracked files; 0 other leaked secrets in `docs/`, `plans/`, `artifacts/` after redacting HIGH-01 in `plans/20260813-cashclaw-customer-readiness/plan.md:304`.
- **Client-side exposure**: 0 `process.env`/`import.meta.env` leaks in `"use client"` components; `wrangler.jsonc`, `next.config.mjs`, `open-next.config.ts` clean.
- **Auth middleware & Worker Hono API**: `src/middleware.ts` unconditionally strips client `x-user-id`, enforces session auth across protected prefixes + `HEAD`, fails closed in production; Worker `authGuard` uses constant-time `ADMIN_TOKEN` check and fails closed.
- **Server Actions & Multi-tenant IDOR**: `src/forest/backtest/actions*.ts`, `src/ee/billing/*`, `src/app/api/ops/work-items/**`, `BotManager`, and `BotQueryService` enforce session + user/workspace ownership; checkout orders are server-authoritative with underpayment/replay locks.
- **Injection / XSS / SSRF / Crypto**: no `eval`/`new Function`/`dangerouslySetInnerHTML`; AES-256-GCM fails closed when `ENCRYPTION_KEY` is absent in production.
- **Trading safety invariants**: `src/tree/exchange/live/` has zero production callers; paper-only mode enforced across bot creation/update/sync; zero lookahead leaks found; backtest engine applies fees and slippage.
- **Verified false positives**: `.gitleaksignore` Bybit HMAC vector (`webcrypto-signer-exchanges.test.ts:92`), Binance docs HMAC vector (`webcrypto-signer.test.ts:39`), `tests/risk/g7_fail_closed.test.ts:481,487` synthetic fixture, `scripts/generate-g12-redteam.ts:78-79` & `security-gate.test.ts:91` sanitizer test strings, `artifacts/signed_strategy_spec_h3_maker.json.sig` (public Ed25519 signature).
