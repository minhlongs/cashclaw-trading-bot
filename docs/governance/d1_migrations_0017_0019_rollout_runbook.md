# D1 Migrations 0017–0019 Staging & Production Rollout Runbook / Sổ Tay Triển Khai D1 Migrations 0017–0019 (Staging & Production)

- **Document Version / Phiên bản:** `1.0.0`
- **Effective Date / Ngày hiệu lực:** `2026-11-18`
- **Migrations Covered / Các bản di trú:**
  - `0017_paper_ledger_and_leases.sql` (`SHA-256: 48c2487bfc590a3057dab7e5c33d49529967ef73a752e5b0feb0d9bd3d2ca530`)
  - `0018_add_h3_maker_strategy.sql` (`SHA-256: ded4acc6d2a82614b737382c4c3bb0a8750279b1623ffcf11237f43227829fd0`)
  - `0019_paper_ledger_positions.sql` (`SHA-256: 10fab8b2cbda6309abb0b16520905923e9b144e7b77d15ec431f5cbc6d723708`)
- **System Posture / Trạng thái Hệ thống:** `PAPER_ONLY` (`liveTradingUnlocked = false`, `G15 = HARD-LOCKED`)

---

## 1. Safety Invariants & Scope / Bất Biến An Toàn & Phạm Vi

### English
1. **Paper-Only Governance Lock:** `liveTradingUnlocked = false` and Gate G15 remains `HARD-LOCKED`. Applying `0017..0019` enables durable paper-forward double-entry accounting, multi-symbol leveraged position hydration, CAS scheduler leases, and `h3_maker` bot persistence only.
2. **D1 Transaction Rule:** None of `0017`, `0018`, or `0019` contain explicit `BEGIN` / `COMMIT` statements, ensuring full compatibility with Cloudflare D1's remote migration execution wrapper.
3. **D1-Safe Table Rebuild (`0018`):** Because Cloudflare D1 (`workerd`) executes migrations inside an implicit transaction with `foreign_keys=ON` (where `PRAGMA foreign_keys=OFF` is a no-op), `0018_add_h3_maker_strategy.sql` uses `PRAGMA defer_foreign_keys=ON`, a fail-closed `_bots_fk_cascade_guard` check, `bots_dg_tmp` staging copy -> `DROP TABLE bots` -> direct `CREATE TABLE bots` (no `ALTER TABLE RENAME` that could rewrite child FKs/views) -> `INSERT INTO bots` -> `DROP TABLE bots_dg_tmp`, and recreates `idx_bots_user`, `idx_bots_user_id`, and `idx_bots_status`.

### Tiếng Việt
1. **Khóa Cứng Paper-Only:** `liveTradingUnlocked = false` và Cổng G15 giữ nguyên trạng thái `HARD-LOCKED`. Chuỗi migration `0017..0019` chỉ phục vụ sổ cái kép bền vững cho chế độ Paper-Forward, khôi phục vị thế đòn bẩy đa cặp, khóa thuê bao lịch trình CAS (`scheduler_bot_leases`) và lưu trữ chiến lược `h3_maker`.
2. **Quy Tắc Giao Dịch D1:** Không file nào trong `0017..0019` chứa `BEGIN` / `COMMIT` thủ công, đảm bảo tương thích tuyệt đối với cơ chế thực thi nguyên tử của Cloudflare D1 `--remote`.
3. **An Toàn Tái Cấu Trúc Bảng D1 (`0018`):** Sử dụng `PRAGMA defer_foreign_keys=ON`, chốt chặn fail-closed `_bots_fk_cascade_guard`, sao lưu tạm sang `bots_dg_tmp` -> `DROP TABLE bots` -> `CREATE TABLE bots` trực tiếp (không dùng `ALTER TABLE RENAME`) -> `INSERT INTO bots` -> `DROP TABLE bots_dg_tmp` và tạo lại đầy đủ 3 chỉ mục (`idx_bots_user`, `idx_bots_user_id`, `idx_bots_status`).

---

## 2. Pre-Flight Checklist & Mandatory Backups / Kiểm Tra Trước Triển Khai & Sao Lưu Bắt Buộc

Run from repository root (`/Users/macbook/trade-bot`) before touching any remote D1 database:

```bash
# 1. Verify full local quality gate & migration rehearsal suite
npm run quality:gate
npx vitest run tests/migrations/d1_migrations_0017_0019_rehearsal.test.ts tests/migrations/d1_migrations_0017_0019_e2e_runtime.test.ts

# 2. Record D1 Time Travel bookmark & export SQL backup for STAGING
npx wrangler d1 time-travel info cashclaw-db-staging --env staging
mkdir -p backups/d1-$(date -u +%Y%m%dT%H%M%SZ)
npx wrangler d1 export cashclaw-db-staging --env staging --remote \
  --output backups/d1-$(date -u +%Y%m%dT%H%M%SZ)/cashclaw-db-staging-pre-0017.sql

# 3. Record D1 Time Travel bookmark & export SQL backup for PRODUCTION
npx wrangler d1 time-travel info cashclaw-db
npx wrangler d1 export cashclaw-db --remote \
  --output backups/d1-$(date -u +%Y%m%dT%H%M%SZ)/cashclaw-db-prod-pre-0017.sql

# 4. Fail-closed lineage & schema-drift preflight on the exported production snapshot.
#    0018 copies bots via an explicit column list, so any drifted/legacy extra column
#    on the live bots table would be silently dropped by the rebuild. The preflight
#    rejects drifted schemas (exit code 2 = BLOCK_*); only exit code 0 (SAFE_SUPPORTED_LINEAGE)
#    may proceed. Import the export into a local SQLite file first:
#      sqlite3 backups/d1-<ts>/cashclaw-db-prod-preflight.sqlite < backups/d1-<ts>/cashclaw-db-prod-pre-0017.sql
#      node scripts/d1-schema-diff.mjs preflight backups/d1-<ts>/cashclaw-db-prod-preflight.sqlite
```

> **Note / Lưu ý:** Never commit `backups/` SQL dumps containing user records or encrypted credentials to git.

---

## 3. Staging Rollout (`cashclaw-db-staging`) / Triển Khai Môi Trường Staging

```bash
# 1. Inspect pending migrations on staging (must list ONLY 0017, 0018, 0019)
npx wrangler d1 migrations list cashclaw-db-staging --env staging --remote

# 2. Apply migrations 0017..0019 on staging
npx wrangler d1 migrations apply cashclaw-db-staging --env staging --remote

# 3. Re-run to verify idempotency ("No migrations to apply!")
npx wrangler d1 migrations apply cashclaw-db-staging --env staging --remote

# 4. Run post-migration SQL verification on staging (Section 5)
```

Do **not** proceed to production unless every query in Section 5 returns clean results on `cashclaw-db-staging`.

---

## 4. Production Maintenance Window & Rollout (`cashclaw-db`) / Triển Khai Production

Because `0018_add_h3_maker_strategy.sql` rebuilds `bots`, schedule a brief quiet window (< 60s) between cron ticks (`* * * * *`) so active Worker isolates are not concurrently writing to `bots` during table swap:

```bash
# 1. Confirm pending migrations on production (must list ONLY 0017, 0018, 0019)
npx wrangler d1 migrations list cashclaw-db --remote

# 2. Fail-closed lineage preflight on the fresh production backup snapshot (Section 2 step 4).
#    MANDATORY: do not apply unless the preflight exits 0.
node scripts/d1-schema-diff.mjs preflight backups/d1-<ts>/cashclaw-db-prod-preflight.sqlite

# 3. Apply migrations 0017..0019 on production D1 BEFORE deploying new Worker bundle
npx wrangler d1 migrations apply cashclaw-db --remote

# 4. Verify idempotency
npx wrangler d1 migrations apply cashclaw-db --remote

# 5. Execute post-migration verification queries (Section 5) against cashclaw-db --remote

# 6. Build & deploy Cloudflare Worker bundle wired to 0017..0019 schema
npm run deploy
```

> **Ordering Rule / Quy tắc Thứ tự:** Always apply `0017..0019` to D1 **before** deploying Worker code that writes `h3_maker` bots or queries `paper_ledger_positions`, because older Worker bundles remain 100% compatible with the widened `bots.strategy` `CHECK` constraint and new durable ledger tables.

---

## 5. Post-Migration Verification Queries / Truy Vấn Kiểm Chứng Sau Di Trú

Replace `<DB_NAME>` with `cashclaw-db-staging --env staging` or `cashclaw-db`:

```bash
# 5.1 Confirm all 19 migrations are recorded
npx wrangler d1 execute <DB_NAME> --remote \
  --command "SELECT id, name, applied_at FROM d1_migrations ORDER BY id ASC;"

# 5.2 Verify SQLite integrity & zero broken foreign keys after 0018 bots rebuild
npx wrangler d1 execute <DB_NAME> --remote \
  --command "PRAGMA integrity_check; PRAGMA foreign_key_check;"

# 5.3 Verify bots CHECK constraint includes h3_maker and zero dangling bots_dg_tmp references exist
npx wrangler d1 execute <DB_NAME> --remote \
  --command "SELECT name, type, sql FROM sqlite_master WHERE sql LIKE '%bots_dg_tmp%';"
npx wrangler d1 execute <DB_NAME> --remote \
  --command "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bots';"

# 5.4 Verify all 6 durable ledger, order intent, lease, and multi-symbol position tables exist
npx wrangler d1 execute <DB_NAME> --remote \
  --command "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('paper_ledger_accounts','paper_ledger_journal','paper_ledger_processed_events','order_intents','scheduler_bot_leases','paper_ledger_positions') ORDER BY name;"
```

Expected results:
- `d1_migrations` ends with `17 | 0017_paper_ledger_and_leases.sql`, `18 | 0018_add_h3_maker_strategy.sql`, `19 | 0019_paper_ledger_positions.sql`.
- `PRAGMA integrity_check` returns `ok`; `PRAGMA foreign_key_check` returns `0` rows.
- `SELECT ... WHERE sql LIKE '%bots_dg_tmp%'` returns `0` rows.
- All `6` durable ledger & scheduler tables are returned.

---

## 6. Emergency Rollback Procedure / Quy Trình Hoàn Tác Khẩn Cấp

1. **Worker Rollback (if Worker deploy regresses while D1 schema is healthy):**
   ```bash
   npm run rollback:worker
   ```
   `0017..0019` are strictly backward-compatible with prior Worker versions (`0017` and `0019` add independent tables; `0018` strictly widens `bots.strategy` `CHECK` without altering existing column names or types).

2. **D1 Point-in-Time Restore via Time Travel (only if remote migration leaves corrupt state):**
   ```bash
   # Restore D1 to the exact bookmark captured in Section 2
   npx wrangler d1 time-travel restore cashclaw-db --bookmark="<PRE_0017_BOOKMARK>"
   ```
   After restoring D1, verify `PRAGMA integrity_check; PRAGMA foreign_key_check;` before re-enabling traffic.
