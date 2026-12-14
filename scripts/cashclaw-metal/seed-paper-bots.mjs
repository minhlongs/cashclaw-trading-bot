#!/usr/bin/env node
/**
 * seed-paper-bots.mjs — Idempotent local Miniflare D1 Paper Bot seeder (ADR-001, $0 real money).
 *
 * Profiles for 2-machine A/B paper comparison:
 *   - Profile A (Node 1): h3_maker (SOL/USDT, binance) + mean_reversion (BTC/USDT, binance)
 *   - Profile B (Node 2): grid (ETH/USDT, okx) + volatility_dca (BTC/USDT, okx)
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

export const PAPER_BOT_PROFILES = Object.freeze({
  A: [
    {
      id: 'cc-a-h3-sol',
      name: 'H3-Maker SOL Carry',
      strategy: 'h3_maker',
      pair: 'SOL/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', minAnnualCarryBps: 50, positionUsd: 1200, rebalanceBps: 25 },
    },
    {
      id: 'cc-a-mr-btc',
      name: 'MeanRev BTC Spot',
      strategy: 'mean_reversion',
      pair: 'BTC/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', window: 6, entryZ: 0.75, takeProfitPct: 0.0025, stopLossPct: 0.004, orderUsd: 1000 },
    },
  ],
  B: [
    {
      id: 'cc-b-grid-eth',
      name: 'Grid ETH OKX',
      strategy: 'grid',
      pair: 'ETH/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', stepPct: 0.0012, maxLevels: 5, orderUsd: 800 },
    },
    {
      id: 'cc-b-dca-btc',
      name: 'VolDCA BTC OKX',
      strategy: 'volatility_dca',
      pair: 'BTC/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', dipPct: 0.0012, takeProfitPct: 0.0025, orderUsd: 900, maxAdds: 4 },
    },
  ],
});

export function findLocalD1Sqlite(repoRoot) {
  if (process.env.CASHCLAW_D1_SQLITE) return process.env.CASHCLAW_D1_SQLITE;
  const dir = path.join(repoRoot, '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject');
  if (!fs.existsSync(dir)) return '';
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] || '';
}

export function seedPaperBots(sqlitePath, profile = 'A') {
  const key = String(profile || 'A').trim().toUpperCase();
  const bots = PAPER_BOT_PROFILES[key];
  if (!bots) {
    throw new Error(`Unknown paper bot profile "${profile}" (expected A or B)`);
  }
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`Local D1 SQLite not found at ${sqlitePath || '(empty)'}; run cashclaw-metal d1 migrate first`);
  }
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    const now = Date.now();
    db.prepare(
      `INSERT OR IGNORE INTO users (id, email, display_name, locale, created_at, updated_at)
       VALUES (?, ?, ?, 'vi', ?, ?)`,
    ).run('usr_local_paper', 'paper@cashclaw.local', 'Local Paper Desk', now, now);

    const insertBot = db.prepare(
      `INSERT OR IGNORE INTO bots (
        id, user_id, name, strategy, pair, exchange, status, config_json,
        capital_allocated, capital_used, total_pnl, win_count, loss_count,
        max_drawdown, total_trades, started_at, created_at, updated_at
      ) VALUES (?, 'usr_local_paper', ?, ?, ?, ?, 'paper_test', ?, ?, 0, 0, 0, 0, 0, 0, ?, ?, ?)`,
    );

    const seeded = [];
    for (const bot of bots) {
      const res = insertBot.run(
        bot.id,
        bot.name,
        bot.strategy,
        bot.pair,
        bot.exchange,
        JSON.stringify(bot.config),
        bot.capitalAllocated,
        now,
        now,
        now,
      );
      seeded.push({ id: bot.id, strategy: bot.strategy, pair: bot.pair, exchange: bot.exchange, inserted: Number(res.changes ?? 0) > 0 });
    }
    return { profile: key, sqlitePath, seeded };
  } finally {
    db.close();
  }
}

function isMainEntry(argv1, selfFile) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfFile);
  } catch {
    return path.resolve(argv1) === path.resolve(selfFile);
  }
}

if (isMainEntry(process.argv[1], __filename)) {
  const args = process.argv.slice(2);
  const opt = (name, fb) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : fb;
  };
  const repoRoot = path.resolve(opt('repo-root', process.env.CASHCLAW_REPO_ROOT || process.cwd()));
  const profile = opt('profile', 'A');
  const sqlitePath = findLocalD1Sqlite(repoRoot);
  const res = seedPaperBots(sqlitePath, profile);
  console.log(JSON.stringify(res, null, 2));
}
