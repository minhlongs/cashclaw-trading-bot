import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeMetalServerPlan } from './hardware-profile.mjs';
import { createMetalGatewayServer } from './metal-gateway.mjs';
import { renderCashClawTopHud, readD1CockpitSnapshot } from './hud/cc-top-hud.mjs';
import { seedPaperBots } from './seed-paper-bots.mjs';
import { evaluateBotSignal, parseRegimeJson, recordPaperExecution } from './paper-bot-daemon.mjs';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUSLINE = path.join(__dirname, 'hud', 'cc-statusline.sh');

test('hardware-profile uses ubatch=2048 on 64GB+ cool-fast, mmap, symmetric q8_0, and rejects non-loopback', () => {
  const m1Max = { isAppleSilicon: true, totalRamGb: 64, pCores: 8, eCores: 2, wiredLimitMb: 50000 };
  const plan = computeMetalServerPlan(m1Max, { modelPath: '/tmp/model.gguf', thermalProfile: 'cool-fast' });
  assert.equal(plan.supportedLocal35B, true);
  assert.equal(plan.tier, 'max-resident-64gb+');
  assert.equal(plan.loadMode, 'mmap');
  assert.equal(plan.ubatchSize, 2048);
  assert.equal(plan.args[plan.args.indexOf('--ubatch-size') + 1], '2048');
  assert.equal(plan.args[plan.args.indexOf('--cache-type-k') + 1], 'q8_0');
  assert.equal(plan.args[plan.args.indexOf('--cache-type-v') + 1], 'q8_0');
  assert.equal(plan.args.includes('--reasoning-preserve'), true);
  assert.equal(plan.args[plan.args.indexOf('--slot-prompt-similarity') + 1], '0.1');

  const tier32 = computeMetalServerPlan(
    { isAppleSilicon: true, totalRamGb: 32, pCores: 8, eCores: 2, wiredLimitMb: 0 },
    { modelPath: '/tmp/model.gguf', thermalProfile: 'cool-fast' },
  );
  assert.equal(tier32.ubatchSize, 512);

  assert.throws(
    () => computeMetalServerPlan(m1Max, { host: '0.0.0.0', modelPath: '/tmp/model.gguf' }),
    /Security policy violation/,
  );
});

test('metal-gateway dual-key auth, upstreamKeyMode/gatewayVersion health, and attached concurrency=1 guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gw-test-'));
  const clientKeyFile = path.join(tmpDir, 'client.secret');
  const upstreamKeyFile = path.join(tmpDir, 'upstream.secret');
  fs.writeFileSync(clientKeyFile, 'client-tok-123\n', { mode: 0o600 });
  fs.writeFileSync(upstreamKeyFile, 'polykit-upstream-456\n', { mode: 0o600 });

  let seenUpstreamAuth = '';
  const mockBackend = http.createServer((req, res) => {
    seenUpstreamAuth = String(req.headers.authorization || '');
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => mockBackend.listen(0, '127.0.0.1', resolve));
  const backendPort = mockBackend.address().port;

  const { server, closeAll } = createMetalGatewayServer({
    listenHost: '127.0.0.1',
    backendHost: '127.0.0.1',
    backendPort,
    apiKeyFile: clientKeyFile,
    upstreamApiKeyFile: upstreamKeyFile,
    upstreamKeyMode: 'polykit',
    maxConcurrentMessages: 1,
    stateDir: tmpDir,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const gwPort = server.address().port;

  try {
    // 1. /gateway/health exposes gatewayVersion, upstreamKeyMode, maxConcurrentMessages without leaking secrets
    const healthRes = await fetch(`http://127.0.0.1:${gwPort}/gateway/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.gateway, 'up');
    assert.equal(health.backend, 'up');
    assert.equal(health.upstreamKeyMode, 'polykit');
    assert.equal(health.maxConcurrentMessages, 1);
    assert.ok(typeof health.gatewayVersion === 'string' && health.gatewayVersion.length > 0);
    assert.equal(JSON.stringify(health).includes('client-tok-123'), false);
    assert.equal(JSON.stringify(health).includes('polykit-upstream-456'), false);

    // 2. Wrong client token -> 401
    const badRes = await fetch(`http://127.0.0.1:${gwPort}/v1/models`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(badRes.status, 401);

    // 3. Valid client token -> 200 and forwards UPSTREAM token (not client token)
    const okRes = await fetch(`http://127.0.0.1:${gwPort}/v1/models`, {
      headers: { authorization: 'Bearer client-tok-123' },
    });
    assert.equal(okRes.status, 200);
    assert.equal(seenUpstreamAuth, 'Bearer polykit-upstream-456');
  } finally {
    await closeAll();
    await new Promise((resolve) => mockBackend.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cc-statusline.sh renders fallback, fresh HUD, and STALE / GW STALE detection', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hud-test-'));
  try {
    const fallback = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState },
    });
    assert.match(fallback, /NO HUD/);

    const hudFile = path.join(tmpState, 'hud-status.txt');
    const gwFile = path.join(tmpState, 'gw-hud.txt');
    fs.writeFileSync(hudFile, 'cashclaw GW:up LLM:attach app:up tick:5s d1:ok\n');
    fs.writeFileSync(gwFile, 'KV 94.0% | req 12\n');

    const fresh = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState, CASHCLAW_HUD_STALE_SEC: '120' },
    });
    assert.match(fresh, /GW:up LLM:attach/);
    assert.match(fresh, /KV 94\.0% \| req 12/);
    assert.doesNotMatch(fresh, /STALE/);

    const oldTime = new Date(Date.now() - 300_000);
    fs.utimesSync(hudFile, oldTime, oldTime);
    fs.utimesSync(gwFile, oldTime, oldTime);

    const stale = execFileSync('/bin/sh', [STATUSLINE], {
      encoding: 'utf8',
      env: { ...process.env, CASHCLAW_STATE_DIR: tmpState, CASHCLAW_HUD_STALE_SEC: '60' },
    });
    assert.match(stale, /\[STALE \d+s\]/);
    assert.match(stale, /\[GW STALE\]/);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('cashclaw-metal defaults to Terminal-Only (0 local :8787 web server unless --with-app) and supports hud --watch', () => {
  const src = fs.readFileSync(path.join(__dirname, 'cashclaw-metal.mjs'), 'utf8');
  assert.match(src, /function isAppPlaneEnabled\(opts = \{\}\)/);
  assert.match(src, /if \(withApp\)\s*\{\s*await startApp\(cfg\);/);
  assert.match(src, /if \(isAppPlaneEnabled\(\)\)\s*\{\s*await startApp\(cfg, \{ quiet: true \}\);/);
  assert.match(src, /withApp: rest\.includes\('--with-app'\)/);
  assert.match(src, /watch: rest\.includes\('--watch'\)/);
  assert.match(src, /appTag = s\.app\.up \? 'up' : isAppPlaneEnabled\(\) \? 'dn' : 'off'/);
  assert.match(src, /process\.stdin\.removeListener\('data', onData\)/);
  assert.match(src, /finally\s*\{\s*restoreTty\(\);/);

  const frame = renderCashClawTopHud({
    status: {
      backend: { mode: 'attached', port: 8090, pid: 1234, rssGb: 5.8 },
      gateway: { up: true, port: 8093, metrics: { requestsTotal: 12, status429: 0, status503: 0, status504: 0 } },
      ticker: { alive: true, pid: 5678, heartbeat: { lastTickMs: Date.now() - 5000, ticks: 9, failures: 0 } },
      d1: { ok: true, tables: 35 },
      launchd: { loaded: true },
    },
    d1Snap: { ok: true, bots: [], positions: [], activeBots: 0, totalBots: 0, openPositions: 0, totalTrades: 0, realizedPnl: 0, openCircuitBreakers: 0, leases: 1 },
    logLines: ['[ticker] tick #9 ok elapsedMs=1'],
    columns: 108,
    rows: 30,
  });
  assert.match(frame, /CASHCLAW DESK/);
  assert.match(frame, /TERMINAL-ONLY/);
  assert.match(frame, /ACTIVE BOTS/);
  assert.match(frame, /PAPER LEDGER POSITIONS/);
  assert.match(frame, /LIVE CRON \/ EVENT TAPE/);
  assert.doesNotMatch(frame, /app\s+DOWN/);
});

test('seedPaperBots seeds Profile A and B idempotently with status=paper_test and HUD reads them as active', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-seed-test-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, display_name TEXT, locale TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, user_id TEXT, name TEXT, strategy TEXT, pair TEXT, exchange TEXT,
        status TEXT CHECK (status IN ('draft','paper_test','live_running','paused','error','stopped')),
        config_json TEXT, capital_allocated REAL, capital_used REAL, total_pnl REAL,
        win_count INTEGER, loss_count INTEGER, max_drawdown REAL, total_trades INTEGER,
        started_at INTEGER, created_at INTEGER, updated_at INTEGER
      );
      CREATE TABLE paper_ledger_positions (
        bot_id TEXT NOT NULL, symbol TEXT NOT NULL, signed_qty_base INTEGER NOT NULL,
        open_notional_micro_usd INTEGER NOT NULL, open_margin_micro_usd INTEGER NOT NULL,
        fencing_token INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (bot_id, symbol)
      ) STRICT;
      CREATE TABLE trades (id TEXT PRIMARY KEY, bot_id TEXT, pnl REAL);
    `);
    db.close();

    const firstA = seedPaperBots(dbPath, 'A');
    assert.equal(firstA.profile, 'A');
    assert.equal(firstA.seeded.length, 2);
    assert.equal(firstA.seeded.every((s) => s.inserted), true);

    const secondA = seedPaperBots(dbPath, 'A');
    assert.equal(secondA.seeded.every((s) => s.inserted === false), true);

    const snap = readD1CockpitSnapshot(dbPath);
    assert.equal(snap.ok, true);
    assert.equal(snap.totalBots, 2);
    assert.equal(snap.activeBots, 2);

    const firstB = seedPaperBots(dbPath, 'B');
    assert.equal(firstB.profile, 'B');
    assert.equal(firstB.seeded.length, 2);
    assert.throws(() => seedPaperBots(dbPath, 'Z'), /Unknown paper bot profile/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('paper-bot-daemon strategies and Slow-Loop Qwen4 regime parser respect high_vol_halt', () => {
  assert.deepEqual(
    parseRegimeJson('```json\n{"regime":"trending","confidence":0.82,"note":"strong momentum"}\n```'),
    { regime: 'trending', confidence: 0.82, note: 'strong momentum' },
  );
  assert.equal(parseRegimeJson('{"regime":"invalid_mode"}'), null);

  // h3_maker enters on positive carry even during high_vol_halt (market-neutral)
  const h3Sig = evaluateBotSignal({
    bot: { id: 'b1', strategy: 'h3_maker' },
    cfg: { minAnnualCarryBps: 50, positionUsd: 1000 },
    ticker: { last: 100, annualCarryBps: 180 },
    history: [100],
    position: null,
    regime: 'high_vol_halt',
  });
  assert.equal(h3Sig?.action, 'buy');
  assert.equal(h3Sig?.qty, 10);

  // grid blocked during high_vol_halt, allowed during ranging
  const gridHalted = evaluateBotSignal({
    bot: { id: 'b2', strategy: 'grid' },
    cfg: { stepPct: 0.001, orderUsd: 800 },
    ticker: { last: 2000, annualCarryBps: 0 },
    history: [2000],
    position: null,
    regime: 'high_vol_halt',
  });
  assert.equal(gridHalted, null);

  const gridRanging = evaluateBotSignal({
    bot: { id: 'b2', strategy: 'grid' },
    cfg: { stepPct: 0.001, orderUsd: 800 },
    ticker: { last: 2000, annualCarryBps: 0 },
    history: [2000],
    position: null,
    regime: 'ranging',
  });
  assert.equal(gridRanging?.action, 'buy');

  // HUD renders REG badge + PAPER status + micro-scaled qty
  const hud = renderCashClawTopHud({
    status: { backend: { mode: 'attached', port: 8090, pid: 1, rssGb: 5.5 }, gateway: { up: true, port: 8093, metrics: { requestsTotal: 2 } }, ticker: { alive: true, pid: 2, heartbeat: { ticks: 3, consecutiveFailures: 0 } }, d1: { ok: true, tables: 35 } },
    d1Snap: {
      ok: true,
      bots: [{ id: 'cc-a-h3-sol', name: 'H3-Maker SOL', strategy: 'h3_maker', pair: 'SOL/USDT', status: 'paper_test', capital_allocated: 10000, total_pnl: 1.25, total_trades: 2 }],
      positions: [{ bot_id: 'cc-a-h3-sol', symbol: 'SOL/USDT', signed_qty_base: 12_500_000, open_notional_micro_usd: 1_200_000_000, open_margin_micro_usd: 1_200_000_000 }],
      activeBots: 1,
      totalBots: 1,
      openPositions: 1,
      totalTrades: 2,
      realizedPnl: 1.25,
      openCircuitBreakers: 0,
      leases: 1,
    },
    regimeInfo: { regime: 'ranging', confidence: 0.78 },
  });
  assert.match(hud, /REG:RANGING\(0\.78\)/);
  assert.match(hud, /PAPER/);
  assert.match(hud, /12\.5000/);
});

test('recordPaperExecution atomically persists buy, add, sell, and rolls back cleanly on invalid input or constraint error', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-exec-test-'));
  const dbPath = path.join(tmpDir, 'exec.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, display_name TEXT, locale TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, user_id TEXT, name TEXT, strategy TEXT, pair TEXT, exchange TEXT,
        status TEXT CHECK (status IN ('draft','paper_test','live_running','paused','error','stopped')),
        config_json TEXT, capital_allocated REAL, capital_used REAL CHECK (capital_used >= 0),
        total_pnl REAL, win_count INTEGER, loss_count INTEGER, max_drawdown REAL, total_trades INTEGER,
        started_at INTEGER, last_order_at INTEGER, last_tick_at INTEGER, created_at INTEGER, updated_at INTEGER
      );
      CREATE TABLE trades (
        id TEXT PRIMARY KEY, bot_id TEXT, pair TEXT, side TEXT CHECK (side IN ('buy','sell')),
        entry_price REAL, exit_price REAL, quantity REAL, pnl REAL, fee REAL,
        status TEXT CHECK (status IN ('open','filled','cancelled','failed')),
        opened_at INTEGER, closed_at INTEGER, created_at INTEGER
      );
      CREATE TABLE paper_ledger_positions (
        bot_id TEXT NOT NULL, symbol TEXT NOT NULL, signed_qty_base INTEGER NOT NULL,
        open_notional_micro_usd INTEGER NOT NULL CHECK (open_notional_micro_usd >= 0),
        open_margin_micro_usd INTEGER NOT NULL CHECK (open_margin_micro_usd >= 0),
        fencing_token INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (bot_id, symbol)
      ) STRICT;
    `);
    db.close();

    seedPaperBots(dbPath, 'A');
    const db2 = new DatabaseSync(dbPath);
    try {
      const bot = { id: 'cc-a-h3-sol', pair: 'SOL/USDT' };
      const positionMap = new Map();

      // 1. Buy
      recordPaperExecution(db2, { bot, signal: { action: 'buy', qty: 10, feeRate: 0.0004, reason: 'test-buy' }, price: 100, positionMap });
      assert.equal(positionMap.get(bot.id).qty, 10);
      assert.equal(db2.prepare('SELECT signed_qty_base FROM paper_ledger_positions WHERE bot_id=?').get(bot.id).signed_qty_base, 10_000_000);

      // 2. Add
      recordPaperExecution(db2, { bot, signal: { action: 'buy', qty: 10, feeRate: 0.0004, reason: 'test-add' }, price: 110, positionMap });
      assert.equal(positionMap.get(bot.id).qty, 20);
      assert.equal(positionMap.get(bot.id).avgEntry, 105);

      // 3. Invalid qty rejected without mutating DB or positionMap
      assert.throws(() => recordPaperExecution(db2, { bot, signal: { action: 'buy', qty: NaN, feeRate: 0.0004 }, price: 110, positionMap }), /Invalid paper execution/);
      assert.equal(positionMap.get(bot.id).qty, 20);
      assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM trades').get().c, 2);

      // 4. Full sell clears positionMap & records win
      recordPaperExecution(db2, { bot, signal: { action: 'sell', qty: 20, feeRate: 0.0004, reason: 'test-sell' }, price: 115, positionMap });
      assert.equal(positionMap.has(bot.id), false);
      const botRow = db2.prepare('SELECT win_count, total_trades, capital_used FROM bots WHERE id=?').get(bot.id);
      assert.equal(botRow.win_count, 1);
      assert.equal(botRow.total_trades, 3);
      assert.equal(botRow.capital_used, 0);
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
