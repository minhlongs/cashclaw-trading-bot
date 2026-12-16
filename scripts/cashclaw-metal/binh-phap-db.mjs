#!/usr/bin/env node
/**
 * binh-phap-db.mjs — Isolated SQLite storage for CashClaw Binh Pháp paper daemon (ADR-001).
 *
 * Keeps Binh Pháp runtime state strictly isolated at:
 *   ${CASHCLAW_BINH_PHAP_DB:-${CASHCLAW_STATE_DIR:-${CASHCLAW_DATA_HOME:-$HOME/.local/share/cashclaw-metal}/state}/binh-phap.sqlite}
 * so the 24/7 paper daemon never writes into `.wrangler/state/v3/d1/` Miniflare D1 SQLite.
 *
 * Self-initializes required tables with `CREATE TABLE IF NOT EXISTS`, WAL mode, and
 * `PRAGMA busy_timeout = 3000`. Zero npm dependencies (`node:sqlite` built-in).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function resolveBinhPhapDbPath({ dbPath, stateDir, dataHome } = {}) {
  if (dbPath) return path.resolve(dbPath);
  if (process.env.CASHCLAW_BINH_PHAP_DB) {
    return path.resolve(process.env.CASHCLAW_BINH_PHAP_DB);
  }
  const resolvedDataHome =
    dataHome ||
    process.env.CASHCLAW_DATA_HOME ||
    path.join(os.homedir(), '.local', 'share', 'cashclaw-metal');
  const resolvedStateDir =
    stateDir ||
    process.env.CASHCLAW_STATE_DIR ||
    path.join(resolvedDataHome, 'state');
  return path.join(resolvedStateDir, 'binh-phap.sqlite');
}

export function ensureBinhPhapSchema(db) {
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT,
      display_name TEXT,
      locale TEXT DEFAULT 'vi',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      strategy TEXT NOT NULL,
      pair TEXT NOT NULL,
      exchange TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'paper_test',
      config_json TEXT NOT NULL DEFAULT '{}',
      capital_allocated REAL NOT NULL DEFAULT 0,
      capital_used REAL NOT NULL DEFAULT 0,
      total_pnl REAL NOT NULL DEFAULT 0,
      win_count INTEGER NOT NULL DEFAULT 0,
      loss_count INTEGER NOT NULL DEFAULT 0,
      max_drawdown REAL NOT NULL DEFAULT 0,
      total_trades INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      last_order_at INTEGER,
      last_tick_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      pair TEXT NOT NULL,
      side TEXT NOT NULL,
      entry_price REAL NOT NULL,
      exit_price REAL,
      quantity REAL NOT NULL,
      pnl REAL NOT NULL DEFAULT 0,
      fee REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'filled',
      opened_at INTEGER NOT NULL,
      closed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS paper_ledger_positions (
      bot_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      signed_qty_base INTEGER NOT NULL DEFAULT 0,
      open_notional_micro_usd INTEGER NOT NULL DEFAULT 0,
      open_margin_micro_usd INTEGER NOT NULL DEFAULT 0,
      fencing_token INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS circuit_breaker_state (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'closed',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS scheduler_bot_leases (
      bot_id TEXT PRIMARY KEY,
      owner_id TEXT,
      expires_at INTEGER,
      updated_at INTEGER
    );
  `);
}

export function openBinhPhapDb(dbPath, { readOnly = false } = {}) {
  if (!dbPath) {
    throw new Error('openBinhPhapDb requires a non-empty dbPath');
  }
  if (!readOnly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = readOnly
    ? new DatabaseSync(dbPath, { open: true, readOnly: true })
    : new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 3000;');
  if (!readOnly) {
    ensureBinhPhapSchema(db);
  }
  return db;
}
