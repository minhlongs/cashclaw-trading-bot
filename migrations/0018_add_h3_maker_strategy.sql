-- Migration 0018: Expand bots.strategy CHECK to include 'h3_maker'
-- Cloudflare D1 (workerd) executes migrations inside an implicit transaction with
-- foreign_keys=ON, where PRAGMA foreign_keys=OFF and PRAGMA legacy_alter_table=ON
-- are no-ops. To guarantee lossless, fail-closed table recreation in D1:
--   1. Enable PRAGMA defer_foreign_keys=ON for the transaction;
--   2. Abort fail-closed BEFORE dropping bots if any child table declares
--      ON DELETE CASCADE or ON DELETE SET against bots (preventing silent row loss);
--   3. Copy bots into bots_dg_tmp, DROP TABLE bots, CREATE TABLE bots directly
--      (no ALTER TABLE RENAME), and INSERT INTO bots so SQLite decrements
--      deferred FK violation counters (nDeferredCons) and preserves views;
--   4. Recreate all bots indexes (idx_bots_user, idx_bots_user_id, idx_bots_status).

PRAGMA defer_foreign_keys=ON;

DROP TABLE IF EXISTS _bots_fk_cascade_guard;
CREATE TABLE _bots_fk_cascade_guard (
  safe INTEGER NOT NULL CHECK (safe = 1)
);
INSERT INTO _bots_fk_cascade_guard (safe)
SELECT 0
  FROM sqlite_master
 WHERE type = 'table'
   AND name NOT IN ('bots', 'bots_dg_tmp', '_bots_fk_cascade_guard')
   AND lower(sql) LIKE '%references%bots%'
   AND (lower(sql) LIKE '%on delete cascade%' OR lower(sql) LIKE '%on delete set%');
DROP TABLE _bots_fk_cascade_guard;

DROP TABLE IF EXISTS bots_dg_tmp;

CREATE TABLE bots_dg_tmp (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('grid', 'mean_reversion', 'volatility_dca', 'h3_maker')),
  pair TEXT NOT NULL,
  exchange TEXT NOT NULL CHECK (exchange IN ('binance', 'bybit', 'okx')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'paper_test', 'live_running', 'paused', 'error', 'stopped')),
  config_json TEXT NOT NULL,
  capital_allocated REAL NOT NULL,
  capital_used REAL DEFAULT 0,
  total_pnl REAL DEFAULT 0,
  win_count INTEGER DEFAULT 0,
  loss_count INTEGER DEFAULT 0,
  max_drawdown REAL DEFAULT 0,
  total_trades INTEGER DEFAULT 0,
  started_at INTEGER,
  stopped_at INTEGER,
  last_error TEXT,
  last_tick_at INTEGER,
  last_order_at INTEGER,
  current_drawdown REAL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO bots_dg_tmp (
  id, user_id, name, strategy, pair, exchange, status, config_json,
  capital_allocated, capital_used, total_pnl, win_count, loss_count,
  max_drawdown, total_trades, started_at, stopped_at, last_error,
  last_tick_at, last_order_at, current_drawdown, created_at, updated_at
)
SELECT
  id, user_id, name, strategy, pair, exchange, status, config_json,
  capital_allocated, capital_used, total_pnl, win_count, loss_count,
  max_drawdown, total_trades, started_at, stopped_at, last_error,
  last_tick_at, last_order_at, current_drawdown, created_at, updated_at
FROM bots;

DROP TABLE bots;

CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('grid', 'mean_reversion', 'volatility_dca', 'h3_maker')),
  pair TEXT NOT NULL,
  exchange TEXT NOT NULL CHECK (exchange IN ('binance', 'bybit', 'okx')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'paper_test', 'live_running', 'paused', 'error', 'stopped')),
  config_json TEXT NOT NULL,
  capital_allocated REAL NOT NULL,
  capital_used REAL DEFAULT 0,
  total_pnl REAL DEFAULT 0,
  win_count INTEGER DEFAULT 0,
  loss_count INTEGER DEFAULT 0,
  max_drawdown REAL DEFAULT 0,
  total_trades INTEGER DEFAULT 0,
  started_at INTEGER,
  stopped_at INTEGER,
  last_error TEXT,
  last_tick_at INTEGER,
  last_order_at INTEGER,
  current_drawdown REAL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO bots (
  id, user_id, name, strategy, pair, exchange, status, config_json,
  capital_allocated, capital_used, total_pnl, win_count, loss_count,
  max_drawdown, total_trades, started_at, stopped_at, last_error,
  last_tick_at, last_order_at, current_drawdown, created_at, updated_at
)
SELECT
  id, user_id, name, strategy, pair, exchange, status, config_json,
  capital_allocated, capital_used, total_pnl, win_count, loss_count,
  max_drawdown, total_trades, started_at, stopped_at, last_error,
  last_tick_at, last_order_at, current_drawdown, created_at, updated_at
FROM bots_dg_tmp;

DROP TABLE bots_dg_tmp;

CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id);
CREATE INDEX IF NOT EXISTS idx_bots_user_id ON bots(user_id);
CREATE INDEX IF NOT EXISTS idx_bots_status ON bots(status);

PRAGMA defer_foreign_keys=OFF;
