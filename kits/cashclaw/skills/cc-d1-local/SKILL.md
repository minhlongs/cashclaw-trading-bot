---
name: cc-d1-local
description: "Work with the local Miniflare D1 SQLite database of the trade-bot repo: apply migrations 0001-0019, run schema-drift preflight, inspect tables and lease rows, and repair drifted local state — all without touching remote Cloudflare D1."
when_to_use: "Invoke for any local database work: migrations, preflight, schema drift, querying bot/ledger/lease tables, or resetting local D1 state."
category: data
keywords: [d1, sqlite, miniflare, migrations, preflight, schema, lease]
argument-hint: "[migrate|preflight|status|query|reset]"
metadata:
  author: cashclaw
  version: "0.1.0"
---

# CashClaw Local D1

The repo's dev/test/desk database is a **local Miniflare D1 SQLite file** at `.wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite`. The remote prod DB (`cashclaw-db`) is production-only and at the 39-DB free cap — never use it for local work.

## Commands (always via the CLI)

```bash
cashclaw-metal d1 migrate     # npx wrangler d1 migrations apply cashclaw-db --local, then preflight
cashclaw-metal d1 preflight   # node scripts/d1-schema-diff.mjs preflight <sqlite> migrations
cashclaw-metal d1 status      # table count, scheduler_bot_leases presence, newest sqlite path
```

Direct read-only queries when needed:
```bash
sqlite3 "file:.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<newest>.sqlite?mode=ro" \
  "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

## Rules

1. **Local only.** `wrangler d1 ... --remote` and `npm run db:apply:remote` are refused by the paper-only-guard hook. The only escape is an explicit founder authorization (CASHCLAW_ALLOW_REMOTE=1 / allow-remote.flag) — never set it yourself.
2. **Schema changes ship as migrations.** Add `migrations/00NN_<name>.sql`, then `cashclaw-metal d1 migrate` locally. Never hand-edit the SQLite schema.
3. **Preflight after every migrate.** It compares the local schema against the migration manifest (`npm run db:manifest` regenerates). A `BLOCK_SCHEMA_DRIFT` verdict means the local DB is from an older generation — see the repair runbook below.
4. **Share the file safely.** The app (:8787) and the cron ticker both open the SQLite file; WAL + `PRAGMA busy_timeout` make this safe. Do not copy the file while a tick is running.

## Repair runbook (drifted local DB)

Precedent: 2026-12 local drift (old-generation `settings`/`user_sessions`) — see `docs/governance/d1_migrations_0017_0019_rollout_runbook.md`.

```bash
# 1. Stop writers
cashclaw-metal stop
# 2. Quarantine the drifted DB (never delete first)
mv .wrangler/state/v3/d1/miniflare-D1DatabaseObject/<newest>.sqlite \
   .wrangler/state/v3/d1/miniflare-D1DatabaseObject/<newest>.sqlite.bak-$(date +%Y%m%d)
# 3. Rebuild from canonical migrations
cashclaw-metal d1 migrate
# 4. Verify
cashclaw-metal d1 preflight   # expect schemaSha256 match, exit 0
cashclaw-metal start
```

If the drifted DB holds data you need, export the tables you care about from the `.bak` with `sqlite3 ... ".mode json SELECT * FROM <table>;"` before rebuilding, and re-import after.

## Lease inspection (cron health)

```sql
SELECT holder, fencing_token, acquired_at_ms, expires_at_ms
FROM scheduler_bot_leases;
```
A healthy 24/7 ticker shows `fencing_token` incrementing and `expires_at_ms ≈ acquired_at_ms + lease window`; stale rows past `expires_at_ms` are reclaimable by the next tick (CAS lease: `INSERT ... ON CONFLICT DO UPDATE WHERE expires_at_ms <= ?`).