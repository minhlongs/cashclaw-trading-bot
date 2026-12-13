// Gate G10: Parameterized SQL & Safe Integer Helpers for Durable Paper Positions.

import { ok, type Result } from '@/lib/result';
import {
  ZERO_BIGINT,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type LedgerPositionRecord,
} from './ledger-types';
import { toSqlIntegers } from './d1-ledger-sql';

// Cross-table fencing sentinel. The abort marker targets paper_order_intents.bot_id
// (NOT NULL) so classifyBatchError maps a stale-token abort to
// STALE_FENCING_TOKEN_ON_INTENT: the stale worker is fenced out of the bot's
// ledger session regardless of which table holds the higher token. Commits that
// carry position mutations use ASSERT_POSITION_PATH_FENCING_SQL to keep the
// POSITION label for position-path fences.
export const ASSERT_POSITION_FENCING_SQL = `
  INSERT INTO paper_order_intents (
    bot_id, client_order_id, symbol, side, order_type, quantity_base,
    filled_qty_base, limit_price_micro_usd, reserved_margin_micro_usd,
    reduce_only, lifecycle_state, fencing_token, created_at_ms, updated_at_ms
  )
  SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
   WHERE EXISTS (
     SELECT 1 FROM scheduler_bot_leases l WHERE l.bot_id = ?1 AND l.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_ledger_positions p WHERE p.bot_id = ?1 AND p.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_ledger_accounts a WHERE a.bot_id = ?1 AND a.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_order_intents i WHERE i.bot_id = ?1 AND i.fencing_token > ?2
   )
`;

// Position-path fencing sentinel for commits that carry position mutations:
// aborts via paper_ledger_positions.bot_id so classifyBatchError labels it
// STALE_FENCING_TOKEN_ON_POSITION.
export const ASSERT_POSITION_PATH_FENCING_SQL = `
  INSERT INTO paper_ledger_positions (
    bot_id, symbol, signed_qty_base, open_notional_micro_usd,
    open_margin_micro_usd, fencing_token, updated_at_ms
  )
  SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL
   WHERE EXISTS (
     SELECT 1 FROM scheduler_bot_leases l WHERE l.bot_id = ?1 AND l.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_ledger_positions p WHERE p.bot_id = ?1 AND p.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_ledger_accounts a WHERE a.bot_id = ?1 AND a.fencing_token > ?2
   ) OR EXISTS (
     SELECT 1 FROM paper_order_intents i WHERE i.bot_id = ?1 AND i.fencing_token > ?2
   )
`;

export const DELETE_BOT_POSITIONS_GUARDED_SQL = `
  DELETE FROM paper_ledger_positions
   WHERE bot_id = ?1
     AND fencing_token <= ?2
     AND NOT EXISTS (
       SELECT 1 FROM scheduler_bot_leases l WHERE l.bot_id = ?1 AND l.fencing_token > ?2
     )
`;

export const UPSERT_BOT_POSITION_GUARDED_SQL = `
  INSERT INTO paper_ledger_positions (
    bot_id, symbol, signed_qty_base, open_notional_micro_usd,
    open_margin_micro_usd, fencing_token, updated_at_ms
  )
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
   WHERE NOT EXISTS (
     SELECT 1 FROM scheduler_bot_leases l WHERE l.bot_id = ?1 AND l.fencing_token > ?6
   )
  ON CONFLICT(bot_id, symbol) DO UPDATE SET
    signed_qty_base = excluded.signed_qty_base,
    open_notional_micro_usd = excluded.open_notional_micro_usd,
    open_margin_micro_usd = excluded.open_margin_micro_usd,
    fencing_token = excluded.fencing_token,
    updated_at_ms = excluded.updated_at_ms
  WHERE paper_ledger_positions.fencing_token <= excluded.fencing_token
`;

export const SELECT_BOT_POSITIONS_SQL = `
  SELECT symbol, signed_qty_base, open_notional_micro_usd, open_margin_micro_usd
    FROM paper_ledger_positions
   WHERE bot_id = ?1
   ORDER BY symbol ASC
`;

export const CHECK_POSITIONS_TABLE_SQL = `
  SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'paper_ledger_positions'
`;

export function mapPositionRow(r: Record<string, number | string>): LedgerPositionRecord {
  return {
    symbol: String(r.symbol),
    signedQtyBase: BigInt(r.signed_qty_base),
    openNotionalMicroUsd: BigInt(r.open_notional_micro_usd),
    openMarginMicroUsd: BigInt(r.open_margin_micro_usd),
  };
}

export function buildPositionBatchStatements(
  db: D1DatabaseLike,
  botId: string,
  fencingToken: number,
  updatedAtMs: number,
  positions: readonly LedgerPositionRecord[],
): Result<D1PreparedStatementLike[]> {
  const stmts: D1PreparedStatementLike[] = [
    db.prepare(ASSERT_POSITION_PATH_FENCING_SQL).bind(botId, fencingToken),
    db.prepare(DELETE_BOT_POSITIONS_GUARDED_SQL).bind(botId, fencingToken),
  ];
  for (const pos of positions) {
    if (pos.signedQtyBase === ZERO_BIGINT) continue;
    const nums = toSqlIntegers([pos.signedQtyBase, pos.openNotionalMicroUsd, pos.openMarginMicroUsd]);
    if (!nums.ok) return nums;
    stmts.push(
      db.prepare(UPSERT_BOT_POSITION_GUARDED_SQL).bind(
        botId, pos.symbol, nums.data[0], nums.data[1], nums.data[2], fencingToken, updatedAtMs,
      ),
    );
  }
  return ok(stmts);
}

const positionsTableCache = new WeakMap<D1DatabaseLike, true>();

export async function hasPositionsTableInDb(db: D1DatabaseLike): Promise<boolean> {
  if (positionsTableCache.get(db) === true) return true;
  const hit = await db.prepare(CHECK_POSITIONS_TABLE_SQL).first<{ name: string }>();
  const present = Boolean(hit?.name);
  if (present) positionsTableCache.set(db, true);
  return present;
}

export async function loadPositionsIfTablePresent(
  db: D1DatabaseLike,
  botId: string,
): Promise<{ readonly hasTable: boolean; readonly positions?: readonly LedgerPositionRecord[] }> {
  const hasTable = await hasPositionsTableInDb(db);
  if (!hasTable) return { hasTable: false };
  const rows = await db.prepare(SELECT_BOT_POSITIONS_SQL).bind(botId).all<Record<string, number | string>>();
  return { hasTable: true, positions: rows.results.map(mapPositionRow) };
}
