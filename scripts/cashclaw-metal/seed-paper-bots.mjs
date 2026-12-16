#!/usr/bin/env node
/**
 * seed-paper-bots.mjs — Idempotent local Miniflare D1 Binh Pháp Paper Bot seeder (ADR-001, $0 real money).
 *
 * Profiles for 2-machine A/B paper comparison (12-Coin Distributed Binh Pháp Kỳ–Chính):
 *   - Profile A (Node 1, Binance Paper — 6 bots):
 *       Chính Binh: SOL 2-Leg Carry (>= 15%/yr)
 *       Kỳ Binh 4H Perp 2-Way: BTC, DOGE, SUI, BNB, LINK
 *   - Profile B (Node 2 THONG, OKX Paper — 6 bots):
 *       Chính Binh: ETH 2-Leg Carry (>= 15%/yr)
 *       Kỳ Binh 4H Perp 2-Way: ETH, XRP, AVAX, NEAR, ADA
 *
 * Legacy VIP-0 fee-burning scalpers (cc-a-h3-sol, cc-a-mr-btc, cc-b-grid-eth, cc-b-dca-btc)
 * are automatically transitioned to `stopped` when seeding Binh Pháp profiles.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

const LEGACY_BOT_IDS = ['cc-a-h3-sol', 'cc-a-mr-btc', 'cc-b-grid-eth', 'cc-b-dca-btc'];

export const PAPER_BOT_PROFILES = Object.freeze({
  A: [
    {
      id: 'cc-bp-a-chinh-sol',
      name: 'ChinhBinh SOL 2Leg',
      strategy: 'h3_maker',
      pair: 'SOL/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'chinh_carry_2leg', carryHurdleBps: 1500, exitCarryBps: 300, maxAllocFrac: 0.30 },
    },
    {
      id: 'cc-bp-a-ky-btc',
      name: 'KyBinh BTC Perp2W',
      strategy: 'mean_reversion',
      pair: 'BTC/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-a-ky-doge',
      name: 'KyBinh DOGE Perp2W',
      strategy: 'mean_reversion',
      pair: 'DOGE/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-a-ky-sui',
      name: 'KyBinh SUI Perp2W',
      strategy: 'mean_reversion',
      pair: 'SUI/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-a-ky-bnb',
      name: 'KyBinh BNB Perp2W',
      strategy: 'mean_reversion',
      pair: 'BNB/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-a-ky-link',
      name: 'KyBinh LINK Perp2W',
      strategy: 'mean_reversion',
      pair: 'LINK/USDT',
      exchange: 'binance',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'A', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
  ],
  B: [
    {
      id: 'cc-bp-b-chinh-eth',
      name: 'ChinhBinh ETH 2Leg',
      strategy: 'h3_maker',
      pair: 'ETH/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'chinh_carry_2leg', carryHurdleBps: 1500, exitCarryBps: 300, maxAllocFrac: 0.30 },
    },
    {
      id: 'cc-bp-b-ky-eth',
      name: 'KyBinh ETH Perp2W',
      strategy: 'volatility_dca',
      pair: 'ETH/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-b-ky-xrp',
      name: 'KyBinh XRP Perp2W',
      strategy: 'volatility_dca',
      pair: 'XRP/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-b-ky-avax',
      name: 'KyBinh AVAX Perp2W',
      strategy: 'volatility_dca',
      pair: 'AVAX/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-b-ky-near',
      name: 'KyBinh NEAR Perp2W',
      strategy: 'volatility_dca',
      pair: 'NEAR/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
    },
    {
      id: 'cc-bp-b-ky-ada',
      name: 'KyBinh ADA Perp2W',
      strategy: 'volatility_dca',
      pair: 'ADA/USDT',
      exchange: 'okx',
      capitalAllocated: 10000,
      config: { mode: 'paper', profile: 'B', binhPhapRole: 'ky_perp_2way_4h', atrStopMult: 2.6, atrTrailMult: 2.8, riskPerTradePct: 0.012, maxPosPct: 0.50 },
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
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT OR IGNORE INTO users (id, email, display_name, locale, created_at, updated_at)
         VALUES (?, ?, ?, 'vi', ?, ?)`,
      ).run('usr_local_paper', 'paper@cashclaw.local', 'Local Paper Desk', now, now);

      // Retire legacy VIP-0 fee-burning scalpers cleanly (stop + flatten paper ledger rows)
      const stopLegacy = db.prepare("UPDATE bots SET status = 'stopped', capital_used = 0, updated_at = ? WHERE id = ? AND status = 'paper_test'");
      const clearLegacyPos = db.prepare('UPDATE paper_ledger_positions SET signed_qty_base = 0, open_notional_micro_usd = 0, open_margin_micro_usd = 0, updated_at_ms = ? WHERE bot_id = ?');
      let retiredLegacy = 0;
      for (const legacyId of LEGACY_BOT_IDS) {
        const r = stopLegacy.run(now, legacyId);
        if (Number(r.changes ?? 0) > 0) {
          retiredLegacy += 1;
          clearLegacyPos.run(now, legacyId);
        }
      }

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
        seeded.push({
          id: bot.id,
          role: bot.config.binhPhapRole,
          strategy: bot.strategy,
          pair: bot.pair,
          exchange: bot.exchange,
          inserted: Number(res.changes ?? 0) > 0,
        });
      }
      db.exec('COMMIT');
      return { profile: key, sqlitePath, retiredLegacy, seeded };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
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
