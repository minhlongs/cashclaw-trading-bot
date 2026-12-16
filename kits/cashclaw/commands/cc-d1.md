---
description: Local D1 operations for CashClaw — migrate, preflight, status, or inspect tables/leases (never --remote)
argument-hint: "[migrate|preflight|status|query <sql>|leases]"
allowed-tools: Bash, Read, Grep, Glob
---

Run local D1 operations per the `cc-d1-local` skill. Request: $ARGUMENTS

Hard rules:
1. LOCAL ONLY — the local Miniflare D1 SQLite at `.wrangler/state/v3/d1/miniflare-D1DatabaseObject/`. Never `wrangler d1 --remote`, never `npm run db:apply:remote`, never create remote databases (prod `cashclaw-db` is at the 39-DB free cap).
2. Schema changes ship as numbered migrations in `migrations/` — never hand-edit the SQLite schema.
3. Stop writers (`cashclaw-metal stop`) before any migrate or repair; restart after.

Dispatch on $ARGUMENTS:
- `migrate` (or empty): `cashclaw-metal d1 migrate`, then verify with `cashclaw-metal d1 preflight` — report the schemaSha256 match.
- `preflight`: `cashclaw-metal d1 preflight` — report verdict (PASS / BLOCK_SCHEMA_DRIFT) and, if drifted, propose the quarantine-and-rebuild runbook from the `cc-d1-local` skill (do not execute it without confirmation).
- `status`: `cashclaw-metal d1 status` — table count, `scheduler_bot_leases` presence, newest sqlite path + size.
- `leases`: read-only query of `scheduler_bot_leases` (holder, fencing_token, acquired_at_ms, expires_at_ms) via `sqlite3` with `mode=ro`; interpret lease freshness against the ticker heartbeat.
- `query <sql>`: run the given SQL read-only (`mode=ro` URI) against the newest local sqlite; show results. Refuse any write SQL — writes go through migrations or the app.

Report exact command output for every step.