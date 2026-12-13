import { describe, expect, it } from 'vitest';
import { createFullChainD1Harness } from './d1-full-chain-harness';

describe('Supreme Command #13 — D1 Migrations 0001..0019 Full-Chain Rehearsal & Negative Suite', () => {
  it('applies full chain 0001 -> 0019 cleanly on empty DB with STRICT tables and all bots indexes', () => {
    const h = createFullChainD1Harness();
    const applied = h.applyMigrationsRange(1, 19);

    expect(applied.length).toBe(19);
    expect(applied.slice(-3)).toEqual([
      '0017_paper_ledger_and_leases.sql',
      '0018_add_h3_maker_strategy.sql',
      '0019_paper_ledger_positions.sql',
    ]);
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);

    const strictTables = (
      h.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%STRICT%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(strictTables).toEqual([
      'paper_journal_entries',
      'paper_ledger_accounts',
      'paper_ledger_positions',
      'paper_order_intents',
      'processed_event_hashes',
      'scheduler_bot_leases',
    ]);

    const botIndexes = (
      h.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bots' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(botIndexes).toEqual(['idx_bots_status', 'idx_bots_user', 'idx_bots_user_id']);
  });

  it('Fixture A — upgrades empty pre-0017 DB (0001..0016 -> 0017..0019) and survives direct re-execution', () => {
    const h = createFullChainD1Harness(16);
    expect(h.integrityCheck()).toBe('ok');

    const incremental = h.applyMigrationsRange(17, 19);
    expect(incremental).toHaveLength(3);
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);

    // Re-running 0017..0019 SQL directly is idempotent
    expect(() => h.applyMigrationsRange(17, 19)).not.toThrow();
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);
  });

  it('Fixture B — preserves 100% of populated multi-tenant pre-0017 rows across 0018 table recreation', () => {
    const h = createFullChainD1Harness(16);
    h.sqlite.exec(`
      INSERT INTO users (id, email, display_name, locale, passcode_hash, created_at, updated_at) VALUES
        ('u_alpha', 'alpha@cashclaw.test', 'Alpha Desk', 'vi', 'hash_a', 1700000001, 1700000001),
        ('u_beta', 'beta@cashclaw.test', 'Beta Quant', 'en', 'hash_b', 1700000002, 1700000002),
        ('u_gamma', 'gamma@cashclaw.test', NULL, 'vi', NULL, 1700000003, 1700000003);

      INSERT INTO bots (
        id, user_id, name, strategy, pair, exchange, status, config_json,
        capital_allocated, capital_used, total_pnl, win_count, loss_count,
        max_drawdown, total_trades, started_at, stopped_at, last_error,
        last_tick_at, last_order_at, current_drawdown, created_at, updated_at
      ) VALUES
        ('bot_1', 'u_alpha', 'BTC Grid Paper', 'grid', 'BTC/USDT', 'binance', 'paper_test', '{"gridLevels":10}', 5000, 1250.5, 84.25, 12, 3, 2.4, 15, 1700000100, NULL, NULL, 1700000900, 1700000850, 0.8, 1700000050, 1700000900),
        ('bot_2', 'u_alpha', 'ETH MeanRev Paused', 'mean_reversion', 'ETH/USDT', 'bybit', 'paused', '{"bbPeriod":20}', 3000, 0, -19.5, 4, 5, 4.1, 9, 1700000200, NULL, NULL, 1700000700, 1700000600, 3.2, 1700000060, 1700000750),
        ('bot_3', 'u_beta', 'SOL VolDCA Running', 'volatility_dca', 'SOL/USDT', 'okx', 'live_running', '{"maxSteps":6}', 8000, 2400, 312.75, 22, 6, 3.9, 28, 1700000300, NULL, NULL, 1700000950, 1700000940, 1.1, 1700000070, 1700000950),
        ('bot_4', 'u_beta', 'BTC Error Bot', 'grid', 'BTC/USDT', 'binance', 'error', '{"gridLevels":8}', 1000, 200, -45.0, 1, 4, 6.5, 5, 1700000400, 1700000500, 'TIMEOUT_EXCHANGE', 1700000500, 1700000490, 6.5, 1700000080, 1700000500),
        ('bot_5', 'u_gamma', 'ETH Stopped Bot', 'mean_reversion', 'ETH/USDT', 'binance', 'stopped', '{"rsiPeriod":14}', 2000, 0, 15.0, 3, 1, 1.2, 4, 1700000410, 1700000800, NULL, 1700000790, 1700000780, 0, 1700000090, 1700000800),
        ('bot_6', 'u_gamma', 'Draft VolDCA', 'volatility_dca', 'BTC/USDT', 'bybit', 'draft', '{"maxSteps":4}', 1500, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, 1700000095, 1700000095);

      INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, exchange_order_id, error_message, opened_at, closed_at, created_at) VALUES
        ('tr_1', 'bot_1', 'BTC/USDT', 'buy', 62000.5, 62800.0, 0.02, 15.99, 1.24, 'filled', 'ord_1', NULL, 1700000500, 1700000501, 1700000500),
        ('tr_2', 'bot_1', 'BTC/USDT', 'sell', 62800.0, NULL, 0.02, NULL, 1.25, 'open', 'ord_2', NULL, 1700000550, NULL, 1700000550);

      INSERT INTO trade_events (id, bot_id, event_type, detail_json, created_at) VALUES
        ('ev_1', 'bot_1', 'start', '{"mode":"paper"}', 1700000100),
        ('ev_2', 'bot_4', 'error', '{"code":"TIMEOUT_EXCHANGE"}', 1700000500);

      INSERT INTO capital_snapshots (id, bot_id, total_capital, realized_pnl, unrealized_pnl, max_drawdown_pct, win_count, loss_count, total_trades, created_at) VALUES
        ('cs_1', 'bot_1', 5084.25, 71.75, 12.5, 0.8, 12, 3, 15, 1700000900);

      INSERT INTO saas_workspace_entitlements (workspace_id, owner_user_id, tier, max_running_bots, max_walk_forward_windows, monthly_llm_credits, managed_llm_pool_enabled, updated_at_ms) VALUES
        ('ws_alpha', 'u_alpha', 'PREMIUM', 5, 8, 5000, 1, 1700000100);

      INSERT INTO saas_workspace_members (user_id, workspace_id, role, created_at_ms) VALUES
        ('u_alpha', 'ws_alpha', 'OWNER', 1700000100);
    `);

    const preBotsSha = h.sha256Query('SELECT * FROM bots ORDER BY id');
    const preTradesSha = h.sha256Query('SELECT * FROM trades ORDER BY id');
    const preEventsSha = h.sha256Query('SELECT * FROM trade_events ORDER BY id');

    h.applyMigrationsRange(17, 19);

    expect(h.sha256Query('SELECT * FROM bots ORDER BY id')).toBe(preBotsSha);
    expect(h.sha256Query('SELECT * FROM trades ORDER BY id')).toBe(preTradesSha);
    expect(h.sha256Query('SELECT * FROM trade_events ORDER BY id')).toBe(preEventsSha);
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);

    // Confirm 'h3_maker' bot now inserts cleanly alongside existing 6 rows
    h.sqlite.exec(`
      INSERT INTO bots (id, user_id, name, strategy, pair, exchange, status, config_json, capital_allocated, created_at, updated_at)
      VALUES ('bot_7_h3', 'u_alpha', 'H3 Basis Maker', 'h3_maker', 'BTC/USDT', 'binance', 'paper_test', '{}', 10000, 1700001000, 1700001000);
    `);
    const totalBots = h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM bots').get() as { cnt: number };
    expect(Number(totalBots.cnt)).toBe(7);
  });

  it('Fixture C — survives RESTRICT/NO ACTION child FKs, views, NULLs, MAX_SAFE_INTEGER ledger rows, and enforces all 6 negative guards', () => {
    const h = createFullChainD1Harness(17);
    h.sqlite.exec(`
      INSERT INTO users (id, email, created_at, updated_at) VALUES ('u_adv', 'adv@cashclaw.test', 1700000000, 1700000000);
      INSERT INTO bots (
        id, user_id, name, strategy, pair, exchange, status, config_json,
        capital_allocated, capital_used, total_pnl, win_count, loss_count,
        max_drawdown, total_trades, started_at, stopped_at, last_error,
        last_tick_at, last_order_at, current_drawdown, created_at, updated_at
      ) VALUES
        ('bot_nulls', 'u_adv', 'Null Optional Bot', 'grid', 'BTC/USDT', 'binance', 'paused', '{}', 0.00000001, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, 1700000000, 1700000000),
        ('bot_boundary', 'u_adv', 'Max Boundary Bot', 'volatility_dca', 'ETH/USDT', 'okx', 'error', '{"unicode":"tiếng_việt"}', 999999999.99, 500000000.50, -123456.789, 999999, 888888, 99.99, 1888887, 0, 2147483647000, 'ERR_BOUNDARY', 2147483647000, 2147483647000, 99.99, 1700000001, 2147483647000);

      CREATE TABLE ext_bot_restrict (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE RESTRICT);
      CREATE TABLE ext_bot_noaction (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id));
      CREATE VIEW v_bot_summary AS SELECT id, strategy, status FROM bots;

      INSERT INTO ext_bot_restrict VALUES ('r_1', 'bot_nulls'), ('r_2', 'bot_boundary');
      INSERT INTO ext_bot_noaction VALUES ('n_1', 'bot_nulls');

      INSERT INTO paper_ledger_accounts (
        bot_id, cash_micro_usd, margin_reserved_micro_usd, position_margin_micro_usd,
        realized_pnl_micro_usd, fees_expense_micro_usd, funding_net_micro_usd,
        initial_capital_micro_usd, version, fencing_token, updated_at_ms
      ) VALUES ('bot_boundary', 9007199254740991, 1500000000, 2500000000, -50000000, 1250000, -250000, 9007199254740991, 3, 9, 1700000100);

      INSERT INTO paper_order_intents VALUES (
        'bot_boundary', 'coid_partial_1', 'ETH/USDT', 'buy', 'limit',
        1000000000, 400000000, 2500000000, 1500000000, 0, 'PARTIALLY_FILLED', 9, 1700000050, 1700000100
      );

      INSERT INTO processed_event_hashes VALUES ('bot_boundary', 'evhash_001', 'FILL_PARTIAL', 1, 1700000100);
      INSERT INTO scheduler_bot_leases VALUES ('bot_boundary', 'ws_adv', 'iso_active', 9, 1700000100, 1700099999);
    `);

    const preSha = h.sha256Query('SELECT * FROM bots ORDER BY id');
    h.applyMigrationsRange(18, 19);

    expect(h.sha256Query('SELECT * FROM bots ORDER BY id')).toBe(preSha);
    expect(h.sqlite.prepare('SELECT * FROM v_bot_summary ORDER BY id').all()).toHaveLength(2);
    expect(h.sqlite.prepare('SELECT * FROM ext_bot_restrict').all()).toHaveLength(2);
    expect(h.sqlite.prepare('SELECT * FROM ext_bot_noaction').all()).toHaveLength(1);

    // Negative 2: Invalid strategy rejected by CHECK
    expect(() =>
      h.sqlite.exec(`
        INSERT INTO bots (id, user_id, name, strategy, pair, exchange, status, config_json, capital_allocated, created_at, updated_at)
        VALUES ('bad_s', 'u_adv', 'Bad', 'h1_momentum', 'BTC/USDT', 'binance', 'draft', '{}', 1000, 1, 1);
      `),
    ).toThrow(/CHECK constraint failed/);

    // Negative 3: Non-integer TEXT & fractional REAL rejected by STRICT INTEGER columns
    expect(() =>
      h.sqlite
        .prepare('INSERT INTO paper_ledger_positions VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('bot_boundary', 'BTC/USDT', 0, 0, 0, 1, 'not_an_int'),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
    expect(() =>
      h.sqlite
        .prepare('INSERT INTO paper_ledger_positions VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('bot_boundary', 'BTC/USDT', 12.75, 0, 0, 1, 1700000200),
    ).toThrow(/cannot store REAL value in INTEGER column/);

    // Negative 4: Invalid enums & overfill invariant on paper_order_intents rejected
    expect(() =>
      h.sqlite.exec("INSERT INTO paper_order_intents VALUES ('bot_boundary','c1','BTC/USDT','hold','limit',10,0,10,0,0,'OPEN',1,1,1)"),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      h.sqlite.exec("INSERT INTO paper_order_intents VALUES ('bot_boundary','c2','BTC/USDT','buy','stop',10,0,10,0,0,'OPEN',1,1,1)"),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      h.sqlite.exec("INSERT INTO paper_order_intents VALUES ('bot_boundary','c3','BTC/USDT','buy','limit',10,0,10,0,0,'UNKNOWN',1,1,1)"),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      h.sqlite.exec("INSERT INTO paper_order_intents VALUES ('bot_boundary','c4','BTC/USDT','buy','limit',10,11,10,0,0,'PARTIALLY_FILLED',1,1,1)"),
    ).toThrow(/CHECK constraint failed/);

    // Negative 5: Duplicate client_order_id & duplicate event_hash rejected
    expect(() =>
      h.sqlite.exec("INSERT INTO paper_order_intents VALUES ('bot_boundary','coid_partial_1','ETH/USDT','buy','limit',10,0,10,0,0,'OPEN',9,1,1)"),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      h.sqlite.exec("INSERT INTO processed_event_hashes VALUES ('bot_boundary','evhash_001','FILL_PARTIAL',2,1700000999)"),
    ).toThrow(/UNIQUE constraint failed/);

    // Negative 6: ON DELETE CASCADE child table triggers fail-closed guard BEFORE DROP TABLE bots
    h.sqlite.exec(`
      CREATE TABLE ext_bot_cascade (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE);
      INSERT INTO ext_bot_cascade VALUES ('cas_1', 'bot_boundary');
    `);
    expect(() => h.applyMigrationsRange(18, 18)).toThrow(/CHECK constraint failed/);
    const preservedCascade = h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM ext_bot_cascade').get() as { cnt: number };
    expect(Number(preservedCascade.cnt)).toBe(1);
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);
  });
});
