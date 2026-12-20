import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeMetalServerPlan } from './hardware-profile.mjs';
import { createMetalGatewayServer } from './metal-gateway.mjs';
import { renderCashClawTopHud, readD1CockpitSnapshot } from './hud/cc-top-hud.mjs';
import { seedPaperBots } from './seed-paper-bots.mjs';
import {
  parseRegimeJson,
  regimeJsonParseFailureCount,
  recordPaperExecution,
  computePositionMtmUsd,
  REGIME_ADVISOR_SYSTEM_PROMPT,
  buildRegimeAdvisorPayload,
  emitFleetTelemetry,
  buildDaemonRunEventSink,
  buildEmptyFleetTelemetry,
} from './paper-bot-daemon.mjs';
import { resolveBinhPhapDbPath, openBinhPhapDb } from './binh-phap-db.mjs';
import {
  resolveConfig,
  resolveGatewayMode,
  resolveTickerApiKeyFile,
  renderLaunchAgentPlist,
  checkCloudflaredSocks5,
  emitStatusTelemetry,
  ensureGitExcludeNeverIndex,
  matchTickerProcsForConfig,
  buildSolanaEnv,
  SOLANA_SUBCOMMANDS,
} from './cashclaw-metal.mjs';
import { computeCexWarPosture, computeHonestFillPrice, getVip0Fees, getNextFundingSettlementMs, AN_BINH_COOLDOWN_MS } from './binh-phap/cex-war-posture.mjs';
import { classifyCexTerrain, evaluateCexFiveSpies } from './binh-phap/cex-terrain-spies.mjs';
import { evaluateChinhCarry2Leg, evaluateKyPerp2Way4h } from './binh-phap/cex-ky-chinh-strategies.mjs';
import { buildVolTargetedPortfolio, runCrossExchangePerpArb, runKyMakerChaseBacktest } from './backtest-v3-breadth.mjs';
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

test('seedPaperBots seeds Binh Phap Profile A/B idempotently, retires legacy scalpers, and HUD reads active bots', () => {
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
      INSERT INTO users VALUES ('usr_local_paper','a@b','Desk','vi',1,1);
      INSERT INTO bots VALUES ('cc-b-grid-eth','usr_local_paper','Legacy Grid','grid','ETH/USDT','okx','paper_test','{}',10000,800,0,0,0,0,1,1,1,1);
      INSERT INTO paper_ledger_positions VALUES ('cc-b-grid-eth','ETH/USDT',500000,800000000,800000000,1,1);
    `);
    db.close();

    const firstA = seedPaperBots(dbPath, 'A');
    assert.equal(firstA.profile, 'A');
    assert.equal(firstA.retiredLegacy, 1);
    assert.equal(firstA.seeded.length, 6);
    assert.equal(firstA.seeded.every((s) => s.inserted), true);

    const secondA = seedPaperBots(dbPath, 'A');
    assert.equal(secondA.seeded.every((s) => s.inserted === false), true);

    const snap = readD1CockpitSnapshot(dbPath);
    assert.equal(snap.ok, true);
    assert.equal(snap.activeBots, 6);
    assert.equal(snap.openPositions, 0);

    const firstB = seedPaperBots(dbPath, 'B');
    assert.equal(firstB.profile, 'B');
    assert.equal(firstB.seeded.length, 6);
    assert.throws(() => seedPaperBots(dbPath, 'Z'), /Unknown paper bot profile/);

    // Verify v3 dynamic-entry timestamped portfolio (late-listed coin must NOT truncate older history)
    const baseTs = Date.UTC(2022, 0, 1);
    const longCurve = Array.from({ length: 300 }, (_, idx) => ({ ts: baseTs + idx * 14_400_000, eq: 10_000 * (1 + idx * 0.0005) }));
    const lateCurve = Array.from({ length: 220 }, (_, idx) => ({ ts: baseTs + (idx + 80) * 14_400_000, eq: 10_000 * (1 + idx * 0.0003) }));
    const vt = buildVolTargetedPortfolio([longCurve, lateCurve], { name: 'test-vt', targetVolAnnual: 0.10, maxLeverage: 2.0 });
    assert.equal(vt.bars, 300); // Zero truncation of the 80 earlier bars
    assert.ok(vt.netRetPct > 0);
    assert.ok(vt.inMktPct > 90);

    // Verify v3 Cross-Exchange Perp-Perp Arb ignores 4H off-boundary collisions, closes open pos at end, and computes excessSharpe
    const H8 = 28_800_000;
    const crossArb = runCrossExchangePerpArb({
      binanceFunding: [
        { fundingTime: H8 * 1, fundingRate: 0.0015 },
        { fundingTime: H8 * 1 + 14_400_000, fundingRate: 0.0050 }, // 4H off-boundary must be ignored
        { fundingTime: H8 * 2, fundingRate: 0.0015 },
        { fundingTime: H8 * 3, fundingRate: 0.0015 },
        { fundingTime: H8 * 4, fundingRate: 0.0015 }, // stays open -> closed at end
      ],
      okxFunding: [
        { fundingTime: H8 * 1, fundingRate: 0.0001 },
        { fundingTime: H8 * 2, fundingRate: 0.0001 },
        { fundingTime: H8 * 3, fundingRate: 0.0001 },
        { fundingTime: H8 * 4, fundingRate: 0.0001 },
      ],
    });
    assert.equal(crossArb.periods8h, 2);
    assert.equal(crossArb.trades, 1);
    assert.ok(crossArb.feesUsd > 0);
    assert.ok(Number.isFinite(crossArb.excessSharpe));

    // Verify runKyMakerChaseBacktest runs cleanly on synthetic candles and returns timestampedCurve
    const synthPerp = Array.from({ length: 270 }, (_, idx) => {
      const c = 100 + (idx > 255 ? (idx - 255) * 2.5 : Math.sin(idx / 5));
      return { openTime: baseTs + idx * 14_400_000, open: c - 0.2, high: c + 0.5, low: c - 0.5, close: c, volume: 1000 };
    });
    const km = runKyMakerChaseBacktest({ perpCandles: synthPerp, fundingEvents: [] });
    assert.equal(km.timestampedCurve.length, 20);
    assert.ok(Number.isFinite(km.summary.netSharpe));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Binh Phap v2 WarPosture 72h recovery, Orthogonal 5-Spy, Chinh 2-Leg persistence, and Ky Perp 2-Way intrabar SL', () => {
  assert.deepEqual(
    parseRegimeJson('```json\n{"regime":"trending","confidence":0.82,"note":"strong momentum"}\n```'),
    { regime: 'trending', confidence: 0.82, note: 'strong momentum' },
  );
  assert.equal(parseRegimeJson('{"regime":"invalid_mode"}'), null);

  // Honest VIP-0 fill prices cross ask/bid + slippage
  const buyFill = computeHonestFillPrice({ side: 'buy', bid: 100, ask: 100.1, last: 100.05, slippageBps: 5 });
  const sellFill = computeHonestFillPrice({ side: 'sell', bid: 100, ask: 100.1, last: 100.05, slippageBps: 5 });
  assert.ok(buyFill > 100.1);
  assert.ok(sellFill < 100);
  assert.equal(getVip0Fees('binance').perpTaker, 0.0005);

  // Exact 00/08/16 UTC funding boundary
  const t0 = Date.UTC(2026, 5, 1, 7, 59, 0);
  assert.equal(getNextFundingSettlementMs(t0), Date.UTC(2026, 5, 1, 8, 0, 0));

  // WarPosture Hard Kill-Switch + deadlock-free 72h recovery
  const wpKill = computeCexWarPosture({ equityUsd: 9600, peakEquityUsd: 10000, equityAtUtcMidnight: 10000, nowMs: 1_000_000 });
  assert.equal(wpKill.mode, 'AN_BINH');
  assert.equal(wpKill.killSwitchTriggered, true);
  assert.equal(wpKill.flattenAll, true);
  assert.equal(wpKill.anBinhUntilMs, 1_000_000 + AN_BINH_COOLDOWN_MS);

  const wpRecover = computeCexWarPosture({
    equityUsd: 8800,
    peakEquityUsd: 10000,
    equityAtUtcMidnight: 8800,
    anBinhUntilMs: wpKill.anBinhUntilMs,
    nowMs: wpKill.anBinhUntilMs + 1000,
  });
  assert.equal(wpRecover.mode, 'PHONG_NGU');
  assert.equal(wpRecover.rebasePeak, true);
  assert.equal(wpRecover.allowNewEntries, true);
  assert.equal(wpRecover.sizeMultiplier, 0.5);

  const wpNormal = computeCexWarPosture({ equityUsd: 10000, peakEquityUsd: 10000, equityAtUtcMidnight: 10000 });
  assert.equal(wpNormal.mode, 'CHINH_CHIEN');

  // Chinh Binh requires 3-period persistence (single spike blocked!)
  const singleSpike = evaluateChinhCarry2Leg({
    cfg: { carryHurdleBps: 1500 },
    ticker: { venue: 'binance', last: 60, perpLast: 60.02, annualCarryBps: 2000 },
    recentCarryBps: [2000],
    terrain: { terrain: 'TRANH_DIA' },
    warPosture: wpNormal,
    position: null,
  });
  assert.equal(singleSpike, null);

  const persistentCarry = evaluateChinhCarry2Leg({
    cfg: { carryHurdleBps: 1500 },
    ticker: { venue: 'binance', last: 60, perpLast: 60.02, annualCarryBps: 1850 },
    recentCarryBps: [1600, 1750, 1850],
    terrain: { terrain: 'TRANH_DIA' },
    warPosture: wpNormal,
    position: null,
  });
  assert.equal(persistentCarry?.action, 'open_2leg');

  // computePositionMtmUsd uses real perpBid/perpAsk and does NOT double-count accruedFundingUsd
  const mtm2Leg = computePositionMtmUsd(
    { mode: '2leg', qty: 10, spotEntry: 100, perpEntry: 100.1, accruedFundingUsd: 50 },
    { bid: 101, ask: 101.1, last: 101.05, perpBid: 101, perpAsk: 101.1 },
  );
  assert.ok(Math.abs(mtm2Leg) < 5);

  // Synthetic 65-bar 4h uptrend + breakout -> THONG_DIA (long) + Orthogonal 5-Spy (NO free singleVenue point!)
  const candles = [];
  for (let i = 0; i < 65; i += 1) {
    const base = 100 + i * 0.4;
    candles.push({ openTime: i * 14400_000, open: base, high: base + 1.5, low: base - 1.5, close: base + 0.4, volume: 1000 });
  }
  candles.push({ openTime: 65 * 14400_000, open: 126, high: 132, low: 125.5, close: 131.5, volume: 1800 });

  const ter = classifyCexTerrain({ candles4h: candles, spreadBps: 2, annualCarryBps: 200 });
  assert.equal(ter.terrain, 'THONG_DIA');
  assert.equal(ter.breakoutDir, 'long');
  const spiesNoCross = evaluateCexFiveSpies({ candles4h: candles, direction: 'long', lastPrice: 131.5, annualCarryBps: 200, crossVenueMid: null, qwenRegime: 'ranging' });
  assert.equal(spiesNoCross.spiesAligned.includes('singleVenue'), false);
  assert.equal(spiesNoCross.spiesAligned.includes('htf1dTrend'), true);
  assert.equal(spiesNoCross.spiesAligned.includes('closedVolExp'), true);

  const kyLong = evaluateKyPerp2Way4h({
    ticker: { venue: 'binance', last: 131.5, perpLast: 131.5, annualCarryBps: 200 },
    candles4h: candles,
    terrain: ter,
    fiveSpies: spiesNoCross,
    warPosture: wpNormal,
    position: null,
    lastSlAtMs: 0,
    nowMs: 100_000_000,
    onClosedBar: true,
  });
  assert.equal(kyLong?.action, 'open_perp');
  assert.equal(kyLong?.side, 'long');

  // Intrabar SL triggers on bar.low <= stopPrice even when close is above stopPrice
  const intrabarSl = evaluateKyPerp2Way4h({
    ticker: { venue: 'binance', last: 130, perpLast: 130, barOpen: 129 },
    candles4h: candles,
    terrain: ter,
    fiveSpies: spiesNoCross,
    warPosture: wpNormal,
    position: { mode: 'perp', side: 'long', qty: 10, avgEntry: 131.5, stopPrice: 124, extremePrice: 132 },
    onClosedBar: false,
    intrabarLow: 122.5,
    intrabarHigh: 131,
  });
  assert.equal(intrabarSl?.action, 'close_perp');
  assert.equal(intrabarSl?.exitPriceOverride, 124);

  // HUD renders WarPosture + Terrain + MTM + MaxDD + REG
  const hud = renderCashClawTopHud({
    status: { backend: { mode: 'attached', port: 8090, pid: 1, rssGb: 5.5 }, gateway: { up: true, port: 8093, metrics: { requestsTotal: 2 } }, ticker: { alive: true, pid: 2, heartbeat: { ticks: 3, consecutiveFailures: 0, posture: 'CHINH_CHIEN' } }, d1: { ok: true, tables: 35 } },
    d1Snap: {
      ok: true,
      bots: [{ id: 'cc-bp-a-chinh-sol', name: 'ChinhBinh SOL 2Leg', strategy: 'h3_maker', pair: 'SOL/USDT', status: 'paper_test', capital_allocated: 10000, total_pnl: 1.25, max_drawdown: 1.2, total_trades: 2 }],
      positions: [{ bot_id: 'cc-bp-a-chinh-sol', symbol: 'SOL/USDT', signed_qty_base: 12_500_000, open_notional_micro_usd: 1_200_000_000, open_margin_micro_usd: 2_400_000_000 }],
      activeBots: 1,
      totalBots: 1,
      openPositions: 1,
      totalTrades: 2,
      realizedPnl: 1.25,
      openCircuitBreakers: 0,
      leases: 1,
    },
    regimeInfo: { regime: 'ranging', confidence: 0.78 },
    binhPhap: { posture: 'CHINH_CHIEN', openMtmUsd: 14.5, mtmDdPct: 1.2, bots: [{ id: 'cc-bp-a-chinh-sol', terrain: 'TRANH_DIA', spies: '4/5' }] },
  });
  assert.match(hud, /CHINH_CHIEN/);
  assert.match(hud, /TRANH_DIA/);
  assert.match(hud, /REG:RANGING\(0\.78\)/);
  assert.match(hud, /12\.5000/);
});

test('recordPaperExecution atomically persists 2-leg carry and Perp 2-Way (long/short) with rollback on invalid input', () => {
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
      const stateStore = { positions: {}, lastSlAtMs: {} };
      const bot2Leg = { id: 'cc-bp-a-chinh-sol', pair: 'SOL/USDT' };
      const ticker = { bid: 99.95, ask: 100.05, last: 100, perpBid: 100.05, perpAsk: 100.15, perpLast: 100.1 };

      // 1. Open 2-leg carry + accrue UTC funding + close -> win_count=1 when funding beats fees
      recordPaperExecution(db2, { bot: bot2Leg, signal: { action: 'open_2leg', qty: 10, marginUsd: 1000, spotFeeRate: 0.001, perpFeeRate: 0.0005, nextFundingMs: 1000, reason: 'test-2leg' }, ticker, slippageBps: 2, stateStore });
      assert.equal(stateStore.positions[bot2Leg.id].mode, '2leg');
      recordPaperExecution(db2, { bot: bot2Leg, signal: { action: 'accrue_funding', paymentUsd: 12.5, nextFundingMs: 2000, reason: 'test-fund' }, ticker, slippageBps: 2, stateStore });
      recordPaperExecution(db2, { bot: bot2Leg, signal: { action: 'close_2leg', qty: 10, spotFeeRate: 0.001, perpFeeRate: 0.0005, reason: 'test-close' }, ticker, slippageBps: 2, stateStore });
      assert.equal(stateStore.positions[bot2Leg.id], undefined);
      assert.equal(db2.prepare('SELECT win_count FROM bots WHERE id=?').get(bot2Leg.id).win_count, 1);

      // 2. Perp 2-Way short open + profitable close
      const botKy = { id: 'cc-bp-a-ky-btc', pair: 'BTC/USDT' };
      recordPaperExecution(db2, { bot: botKy, signal: { action: 'open_perp', side: 'short', qty: 0.1, feeRate: 0.0005, stopPrice: 49000, extremePrice: 47000, reason: 'test-short' }, ticker: { last: 47000, perpBid: 46995, perpAsk: 47005, perpLast: 47000 }, slippageBps: 2, stateStore });
      assert.equal(stateStore.positions[botKy.id].side, 'short');
      assert.throws(() => recordPaperExecution(db2, { bot: botKy, signal: { action: 'open_perp', side: 'long', qty: NaN, feeRate: 0.0005 }, ticker: { last: 47000, perpLast: 47000 }, stateStore }), /Invalid paper execution/);
      recordPaperExecution(db2, { bot: botKy, signal: { action: 'close_perp', side: 'short', qty: 0.1, feeRate: 0.0005, isStopLoss: false, reason: 'test-short-tp' }, ticker: { last: 45000, perpBid: 44995, perpAsk: 45005, perpLast: 45000 }, slippageBps: 2, stateStore });
      assert.equal(stateStore.positions[botKy.id], undefined);
      assert.equal(db2.prepare('SELECT win_count FROM bots WHERE id=?').get(botKy.id).win_count, 1);
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('immutable release install creates releases/<ver>-<sha>, flips current/ atomically, links bin, and renders current/ launchd plist', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-release-test-'));
  const dataHome = path.join(tmpDir, 'data-home');
  const binDir = path.join(tmpDir, 'bin');
  const installSh = path.join(__dirname, 'install.sh');
  try {
    // 1. First install -> releases/0.1.0-r1
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-r1',
      },
    });
    const rel1 = path.join(dataHome, 'releases', '0.1.0-r1');
    assert.equal(fs.existsSync(path.join(rel1, 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs')), true);
    assert.equal(fs.existsSync(path.join(rel1, 'kits', 'cashclaw', 'kit.yaml')), true);
    assert.equal(fs.existsSync(path.join(rel1, 'RELEASE_META.json')), true);
    assert.equal(fs.existsSync(path.join(rel1, '.git')), false);
    const solanaRel = path.join(rel1, 'scripts', 'cashclaw-metal', 'solana-desk-py');
    assert.equal(fs.existsSync(path.join(solanaRel, 'config.py')), true);
    assert.equal(fs.existsSync(path.join(solanaRel, 'enter.py')), true);
    assert.equal(fs.existsSync(path.join(solanaRel, 'solana-guard-config.schema.json')), true);
    assert.equal(fs.existsSync(path.join(solanaRel, '__pycache__')), false);
    assert.equal(fs.existsSync(path.join(solanaRel, '.pytest_cache')), false);
    assert.equal(fs.existsSync(path.join(solanaRel, '.venv')), false);

    const currentLink = path.join(dataHome, 'current');
    assert.equal(fs.lstatSync(currentLink).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(currentLink), 'releases/0.1.0-r1');
    assert.equal(fs.realpathSync(currentLink), fs.realpathSync(rel1));

    const binLink = path.join(binDir, 'cashclaw-metal');
    assert.equal(fs.lstatSync(binLink).isSymbolicLink(), true);
    assert.equal(
      fs.readlinkSync(binLink),
      path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs'),
    );

    // 2. Second install -> releases/0.1.0-r2 flips current/ atomically while preserving r1
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-r2',
      },
    });
    assert.equal(fs.readlinkSync(currentLink), 'releases/0.1.0-r2');
    assert.equal(fs.existsSync(rel1), true, 'previous immutable release must remain intact');

    // 3. Plist rendering points to current/ and never hardcodes a mutable repo path
    const stateDir = path.join(dataHome, 'state');
    const plistXml = renderLaunchAgentPlist({
      repoRoot: '/Users/example/mutable-repo-should-not-appear',
      dataHome,
      stateDir,
      currentEntry: path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs'),
    });
    assert.ok(plistXml, 'plist template must render');
    assert.equal(
      plistXml.includes(`<string>${path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs')}</string>`),
      true,
    );
    assert.equal(plistXml.includes('<string>supervise</string>'), true);
    assert.equal(plistXml.includes('mutable-repo-should-not-appear'), false);
    assert.equal(plistXml.includes('LIVE_TRADING_ENABLED'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Binh Phap isolated SQLite self-initializes at state/binh-phap.sqlite without touching .wrangler', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bp-iso-'));
  const dataHome = path.join(tmpDir, 'data-home');
  const stateDir = path.join(dataHome, 'state');
  const fakeRepo = path.join(tmpDir, 'fake-repo');
  fs.mkdirSync(fakeRepo, { recursive: true });
  const prevEnv = process.env.CASHCLAW_BINH_PHAP_DB;
  delete process.env.CASHCLAW_BINH_PHAP_DB;
  try {
    const dbPath = resolveBinhPhapDbPath({ stateDir, dataHome });
    assert.equal(dbPath, path.join(stateDir, 'binh-phap.sqlite'));
    assert.equal(dbPath.includes('.wrangler'), false);

    // Self-initializes from scratch (file does not exist yet)
    const seeded = seedPaperBots(dbPath, 'A');
    assert.equal(seeded.profile, 'A');
    assert.equal(seeded.seeded.length, 6);
    assert.equal(fs.existsSync(dbPath), true);
    assert.equal(fs.existsSync(path.join(fakeRepo, '.wrangler')), false);

    const db = openBinhPhapDb(dbPath);
    try {
      const stateStore = { positions: {}, lastSlAtMs: {} };
      const bot = { id: 'cc-bp-a-chinh-sol', pair: 'SOL/USDT' };
      const ticker = { bid: 100, ask: 100.1, last: 100.05, perpBid: 100.1, perpAsk: 100.2, perpLast: 100.15 };
      recordPaperExecution(db, {
        bot,
        signal: { action: 'open_2leg', qty: 5, marginUsd: 500, spotFeeRate: 0.001, perpFeeRate: 0.0005, nextFundingMs: 1000, reason: 'iso-test' },
        ticker,
        slippageBps: 2,
        stateStore,
      });
    } finally {
      db.close();
    }

    const snap = readD1CockpitSnapshot(dbPath);
    assert.equal(snap.ok, true);
    assert.equal(snap.activeBots, 6);
    assert.equal(snap.openPositions, 1);
    assert.equal(snap.totalTrades, 1);
    assert.equal(fs.existsSync(path.join(fakeRepo, '.wrangler')), false);
  } finally {
    if (prevEnv !== undefined) process.env.CASHCLAW_BINH_PHAP_DB = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cloudflared :1080 TCP doctor check and QuantKit fleet telemetry atomic emission', async () => {
  // 1. Live ephemeral TCP server -> ok: true; closed port -> ok: false (non-fatal)
  const srv = net.createServer((sock) => sock.end());
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const openPort = srv.address().port;
  const openRes = await checkCloudflaredSocks5(openPort, '127.0.0.1');
  assert.equal(openRes.ok, true);
  assert.match(openRes.detail, /listening/);

  await new Promise((resolve) => srv.close(resolve));
  const closedRes = await checkCloudflaredSocks5(openPort, '127.0.0.1');
  assert.equal(closedRes.ok, false);
  assert.match(closedRes.detail, /not listening/);

  // 2. Atomic fleet telemetry emission to explicit temp path + status helper
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fleet-tel-'));
  const telPath = path.join(tmpDir, 'quantkit', 'fleet-telemetry', 'cashclaw.json');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const res = emitFleetTelemetry(
      {
        status: 'ok',
        pid: 4242,
        tickCount: 19,
        mtmPnl: 14.567,
        drawdownPct: 0.423,
        posture: 'CHINH_CHIEN',
        regime: 'trending',
        equityUsd: 60014.57,
        updatedAtMs: 1797423058183,
      },
      { telemetryFile: telPath },
    );
    assert.equal(res.written, true);
    const parsed = JSON.parse(fs.readFileSync(telPath, 'utf8'));
    assert.equal(parsed.service, 'cashclaw');
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.pid, 4242);
    assert.equal(parsed.tickCount, 19);
    assert.equal(parsed.mtmPnl, 14.57);
    assert.equal(parsed.drawdownPct, 0.42);
    assert.equal(parsed.paperOnly, true);
    assert.equal(typeof parsed.updatedAt, 'string');

    // Verify status helper reads binh-phap-telemetry.json and emits
    fs.writeFileSync(
      path.join(stateDir, 'binh-phap-telemetry.json'),
      JSON.stringify({ openMtmUsd: -3.25, mtmDdPct: 1.15, posture: 'THU_BINH', equityUsd: 59996.75, updatedAtMs: 1797423060000 }),
    );
    const statusEmit = emitStatusTelemetry(
      { stateDir },
      { ticker: { alive: true, pid: 9999, heartbeat: { ticks: 55, lastStatus: 'ok', regime: 'ranging', lastTickMs: 1797423060000 } } },
      { telemetryFile: telPath },
    );
    assert.equal(statusEmit.written, true);
    const parsed2 = JSON.parse(fs.readFileSync(telPath, 'utf8'));
    assert.equal(parsed2.pid, 9999);
    assert.equal(parsed2.tickCount, 55);
    assert.equal(parsed2.mtmPnl, -3.25);
    assert.equal(parsed2.drawdownPct, 1.15);
    assert.equal(parsed2.posture, 'THU_BINH');
    assert.equal(parsed2.paperOnly, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Qwen4 regime advisor uses 100% static system prompt prefix for KV-cache hits', () => {
  const snapA = [
    { pair: 'BTC/USDT', ts: '2026-12-16T00:00:00Z', price: 92100.5, chg24hPct: 2.4, realizedVolPct: 41.2, atrPct: 1.8, annualCarryBps: 1120, terrain: 'TONG_DIA' },
  ];
  const snapB = [
    { pair: 'SOL/USDT', ts: '2026-12-16T12:34:56Z', price: 185.12, chg24hPct: -6.8, realizedVolPct: 78.9, atrPct: 4.5, annualCarryBps: -340, terrain: 'TU_DIA' },
    { pair: 'ETH/USDT', ts: '2026-12-16T12:34:56Z', price: 3420.0, chg24hPct: -3.1, realizedVolPct: 55.0, atrPct: 2.9, annualCarryBps: 450, terrain: 'AI_DIA' },
  ];

  const payloadA = buildRegimeAdvisorPayload(snapA);
  const payloadB = buildRegimeAdvisorPayload(snapB);

  // Byte-identical static system prompt across completely different timestamps/markets
  assert.equal(payloadA.system, REGIME_ADVISOR_SYSTEM_PROMPT);
  assert.equal(payloadA.system, payloadB.system);
  assert.equal(Buffer.compare(Buffer.from(payloadA.system, 'utf8'), Buffer.from(payloadB.system, 'utf8')), 0);

  // Zero dynamic market/timestamp leakage in system prompt
  assert.equal(payloadA.system.includes('92100'), false);
  assert.equal(payloadA.system.includes('2026-12-16'), false);
  assert.equal(payloadA.system.includes('BTC/USDT'), false);

  // Dynamic context strictly lives in user message
  assert.equal(payloadA.messages.length, 1);
  assert.equal(payloadA.messages[0].role, 'user');
  assert.equal(payloadA.messages[0].content.includes('92100.5'), true);
  assert.equal(payloadB.messages[0].content.includes('185.12'), true);
  assert.notEqual(payloadA.messages[0].content, payloadB.messages[0].content);

  // Token budget must exceed llama-server --reasoning-budget (256) so JSON output is not truncated
  assert.ok(payloadA.max_tokens >= 512, `expected max_tokens >= 512, got ${payloadA.max_tokens}`);
});

test('install.sh rejects invalid CASHCLAW_RELEASE_ID and preserves prior release on same-ID reinstall', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reinstall-test-'));
  const dataHome = path.join(tmpDir, 'data-home');
  const binDir = path.join(tmpDir, 'bin');
  const installSh = path.join(__dirname, 'install.sh');
  try {
    // 1. Invalid CASHCLAW_RELEASE_ID values must fail non-zero
    for (const badId of ['../state', '..', '.', 'bad/slash', 'bad space']) {
      const res = spawnSync('/bin/bash', [installSh], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CASHCLAW_DATA_HOME: dataHome,
          CASHCLAW_BIN_DIR: binDir,
          CASHCLAW_RELEASE_ID: badId,
        },
      });
      assert.notEqual(res.status, 0, `expected non-zero exit for invalid RELEASE_ID="${badId}"`);
      assert.match(res.stderr, /invalid RELEASE_ID/);
    }

    // 2. First install with CASHCLAW_RELEASE_ID=0.1.0-same
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-same',
      },
    });
    const relOrig = path.join(dataHome, 'releases', '0.1.0-same');
    const sentinel = path.join(relOrig, 'SENTINEL.txt');
    fs.writeFileSync(sentinel, 'keep-me\n');

    // 3. Re-running with the exact same CASHCLAW_RELEASE_ID must preserve relOrig and flip current to a fresh dir
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-same',
      },
    });
    assert.equal(fs.existsSync(sentinel), true, 'prior release dir must not be deleted in-place');
    const newTarget = fs.readlinkSync(path.join(dataHome, 'current'));
    assert.notEqual(newTarget, 'releases/0.1.0-same');
    assert.match(newTarget, /^releases\/0\.1\.0-same-\d+-\d+$/);
    const relNew = path.join(dataHome, newTarget);
    assert.equal(fs.existsSync(path.join(relNew, 'RELEASE_META.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ensureGitExcludeNeverIndex skips immutable release dirs without .git and doctor accepts RELEASE_META.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-immutable-doc-'));
  const dataHome = path.join(tmpDir, 'data-home');
  const binDir = path.join(tmpDir, 'bin');
  const installSh = path.join(__dirname, 'install.sh');
  try {
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-doc',
      },
    });
    const releaseDir = path.join(dataHome, 'releases', '0.1.0-doc');
    assert.equal(fs.existsSync(path.join(releaseDir, '.git')), false);

    // ensureGitExcludeNeverIndex must NOT create .git inside an immutable release dir
    const updated = ensureGitExcludeNeverIndex(releaseDir);
    assert.equal(updated, false);
    assert.equal(fs.existsSync(path.join(releaseDir, '.git')), false);

    // Run `doctor --json` from the immutable current/ entry point (unset CASHCLAW_REPO_ROOT)
    const env = {
      ...process.env,
      CASHCLAW_DATA_HOME: dataHome,
      CASHCLAW_STATE_DIR: path.join(dataHome, 'state'),
      CASHCLAW_BIN_DIR: binDir,
    };
    delete env.CASHCLAW_REPO_ROOT;
    const currentEntry = path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
    const res = spawnSync(process.execPath, [currentEntry, 'doctor', '--json'], {
      encoding: 'utf8',
      cwd: tmpDir,
      env,
    });
    const parsed = JSON.parse(res.stdout);
    const repoRootCheck = parsed.checks.find((c) => c.name === 'repo-root');
    const workerBuildCheck = parsed.checks.find((c) => c.name === 'worker-build');
    assert.ok(repoRootCheck, 'repo-root check must be present');
    assert.equal(repoRootCheck.ok, true, 'repo-root must pass when RELEASE_META.json exists');
    assert.equal(repoRootCheck.level, 'ok');
    assert.ok(workerBuildCheck, 'worker-build check must be present');
    assert.notEqual(workerBuildCheck.level, 'fail', 'worker-build must be warn (non-fatal) in immutable release');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('matchTickerProcsForConfig finds daemon across release upgrades via pid, --state-dir, or --db-path', () => {
  const cfg = {
    repoRoot: '/data/releases/0.1.0-r2',
    stateDir: '/data/state',
    binhPhapDb: '/data/state/binh-phap.sqlite',
    paths: {
      tickerScript: '/data/releases/0.1.0-r2/scripts/cashclaw-metal/paper-bot-daemon.mjs',
    },
  };
  const procs = [
    {
      pid: 1001,
      command: 'node /data/releases/0.1.0-r1/scripts/cashclaw-metal/paper-bot-daemon.mjs --db-path /data/state/binh-phap.sqlite --state-dir /data/state',
    },
    {
      pid: 1002,
      command: 'node /other/releases/0.1.0-r1/scripts/cashclaw-metal/paper-bot-daemon.mjs --db-path /other/state/binh-phap.sqlite --state-dir /other/state',
    },
    {
      pid: 1003,
      command: 'node /legacy/paper-bot-daemon.mjs',
    },
  ];
  const matched = matchTickerProcsForConfig(procs, cfg, 1003);
  assert.deepEqual(
    matched.map((p) => p.pid),
    [1001, 1003],
  );
});

test('cashclaw-metal solana CLI wrapper enforces non-custodial LIVE_TRADING_ENABLED=false, supports --help/watch/test, and rejects unknown subcommands', () => {
  const cliEntry = path.join(__dirname, 'cashclaw-metal.mjs');

  // 1. buildSolanaEnv enforces LIVE_TRADING_ENABLED=false and strips wallet secret env vars
  const sanitized = buildSolanaEnv({
    PATH: process.env.PATH,
    LIVE_TRADING_ENABLED: 'true',
    SOLANA_PRIVATE_KEY: 'super-secret',
    WALLET_SEED_PHRASE: 'twelve words',
    MNEMONIC: 'abandon',
    KEYPAIR_PATH: '/tmp/kp.json',
    SECRET_KEY: 'hidden',
    SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
    QWEN_BASE_URL: 'http://127.0.0.1:8091/v1',
  });
  assert.equal(sanitized.LIVE_TRADING_ENABLED, 'false');
  assert.equal(sanitized.SOLANA_PRIVATE_KEY, undefined);
  assert.equal(sanitized.WALLET_SEED_PHRASE, undefined);
  assert.equal(sanitized.MNEMONIC, undefined);
  assert.equal(sanitized.KEYPAIR_PATH, undefined);
  assert.equal(sanitized.SECRET_KEY, undefined);
  assert.equal(sanitized.SOLANA_RPC_URL, 'https://api.mainnet-beta.solana.com');
  assert.equal(sanitized.QWEN_BASE_URL, 'http://127.0.0.1:8091/v1');
  assert.equal(sanitized.PYTHONDONTWRITEBYTECODE, '1');
  const withState = buildSolanaEnv({}, { stateDir: '/tmp/cc-state', solanaDir: '/tmp/cc-sol' });
  assert.equal(withState.SOLANA_DATA_DIR, path.join('/tmp/cc-state', 'solana-desk'));
  assert.equal(withState.PYTHONPATH, '/tmp/cc-sol');
  assert.ok(SOLANA_SUBCOMMANDS.enter === 'enter.py' && SOLANA_SUBCOMMANDS.watch === 'watch.py');

  // 2. `cashclaw-metal solana --help` exits 0 with non-custodial help output
  const helpRes = spawnSync(process.execPath, [cliEntry, 'solana', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, LIVE_TRADING_ENABLED: 'true' },
  });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /LIVE_TRADING_ENABLED=false/);
  assert.match(helpRes.stdout, /enter <mint>/);
  assert.match(helpRes.stdout, /test \[pytest-args/);

  // 3. `cashclaw-metal solana watch --help` forwards args safely to watch.py
  const watchHelpRes = spawnSync(process.execPath, [cliEntry, 'solana', 'watch', '--help'], {
    encoding: 'utf8',
  });
  assert.equal(watchHelpRes.status, 0);
  assert.match(watchHelpRes.stdout, /Continuous Solana DevWatch position watcher/);

  // 4. Unknown / path-traversal / prototype-key subcommands fail closed with non-zero status
  for (const badSub of ['../../etc/passwd', 'toString', '__proto__']) {
    const badSubRes = spawnSync(process.execPath, [cliEntry, 'solana', badSub], {
      encoding: 'utf8',
    });
    assert.notEqual(badSubRes.status, 0);
    assert.match(badSubRes.stderr, /unknown solana subcommand/);
  }

  // 5. `cashclaw-metal solana test` runs pytest suite cleanly
  const testRes = spawnSync(process.execPath, [cliEntry, 'solana', 'test', '-q'], {
    encoding: 'utf8',
  });
  assert.equal(testRes.status, 0, testRes.stdout + testRes.stderr);
  assert.match(testRes.stdout, /43 passed/);
});

test('install.sh snapshots solana-desk-py into immutable release while excluding Python caches', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-solana-rel-'));
  const dataHome = path.join(tmpDir, 'data-home');
  const binDir = path.join(tmpDir, 'bin');
  const installSh = path.join(__dirname, 'install.sh');
  try {
    execFileSync('/bin/bash', [installSh], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CASHCLAW_DATA_HOME: dataHome,
        CASHCLAW_BIN_DIR: binDir,
        CASHCLAW_RELEASE_ID: '0.1.0-solana',
      },
    });
    const relSolana = path.join(dataHome, 'releases', '0.1.0-solana', 'scripts', 'cashclaw-metal', 'solana-desk-py');
    assert.equal(fs.existsSync(path.join(relSolana, 'README.md')), true);
    assert.equal(fs.existsSync(path.join(relSolana, 'watch.py')), true);
    assert.equal(fs.existsSync(path.join(relSolana, 'tests', 'test_solana_desk.py')), true);

    // Recursively verify zero __pycache__, .pytest_cache, .venv, or *.pyc leaked into the release
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        assert.notEqual(entry.name, '__pycache__', `found __pycache__ in ${dir}`);
        assert.notEqual(entry.name, '.pytest_cache', `found .pytest_cache in ${dir}`);
        assert.notEqual(entry.name, '.venv', `found .venv in ${dir}`);
        assert.equal(entry.name.endsWith('.pyc'), false, `found .pyc file ${entry.name} in ${dir}`);
        if (entry.isDirectory()) walk(path.join(dir, entry.name));
      }
    };
    walk(relSolana);

    // Verify `solana --help` works from the installed immutable current/ entrypoint
    const currentEntry = path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
    const res = spawnSync(process.execPath, [currentEntry, 'solana', '--help'], { encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /LIVE_TRADING_ENABLED=false/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Nautilus Metal parity sink emits SHA-256 hash-chained JSONL RunEvents and enforces trading-state & stop gates', async () => {
  const {
    createMetalRunEventSink,
    evaluateMetalStopTrigger,
    evaluateMetalTradingStateGate,
    mapWarPostureToTradingState,
    recordPaperExecution,
  } = await import('./paper-bot-daemon.mjs');
  const { computeMetalRunEventHash } = await import('./nautilus-parity-sink.mjs');

  assert.equal(mapWarPostureToTradingState('AN_BINH'), 'HALTED');
  assert.equal(mapWarPostureToTradingState('THU_BINH'), 'REDUCING');
  assert.equal(mapWarPostureToTradingState('TIEN_BINH'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('UNKNOWN'), 'HALTED');

  assert.equal(evaluateMetalTradingStateGate('REDUCING', false).allowed, false);
  assert.equal(evaluateMetalTradingStateGate('REDUCING', true).allowed, true);
  assert.equal(evaluateMetalTradingStateGate('HALTED', false).allowed, false);
  assert.equal(evaluateMetalTradingStateGate('HALTED', true).allowed, true);

  assert.equal(evaluateMetalStopTrigger({ side: 'LONG', stopPrice: 95 }, 94.5).triggered, true);
  assert.equal(evaluateMetalStopTrigger({ side: 'SHORT', stopPrice: 105 }, 105.5).triggered, true);
  assert.equal(evaluateMetalStopTrigger({ side: 'LONG', stopPrice: 95 }, 98).triggered, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-nautilus-jsonl-'));
  try {
    const jsonlPath = path.join(tmpDir, 'run-events.jsonl');
    const sink = createMetalRunEventSink({ runId: 'metal-run-1', botId: 'cc-bp-a-ky-btc', filePath: jsonlPath });
    sink.append({ eventType: 'RUN_STARTED', tsMs: 1_000, payload: { mode: 'paper_only' } });

    const blocked = recordPaperExecution(null, {
      bot: { id: 'cc-bp-a-ky-btc', pair: 'BTC/USDT' },
      signal: { action: 'open_perp', qty: 0.1, tradingState: 'HALTED' },
      ticker: { last: 50_000 },
      stateStore: { positions: {} },
      runEventSink: sink,
    });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.reason, 'TRADING_STATE_HALTED');

    const lines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[1].seq, 2);
    assert.equal(lines[1].prevHash, lines[0].eventHash);
    assert.equal(lines[1].eventType, 'RISK_BLOCKED');
    const { eventHash, ...base1 } = lines[1];
    assert.equal(computeMetalRunEventHash(base1), eventHash);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('paper-bot-daemon queryRecentClosedTrades and formatBotTelemetryReason return accurate telemetry', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { ensureBinhPhapSchema } = await import('./binh-phap-db.mjs');
  const { queryRecentClosedTrades, formatBotTelemetryReason } = await import('./paper-bot-daemon.mjs');

  // 1. formatBotTelemetryReason: chinh_carry_2leg reports carry hurdle, never 4H breakout terrain.reason
  const carryBelow = formatBotTelemetryReason({
    role: 'chinh_carry_2leg',
    sig: null,
    terrain: { reason: '4h-breakout-waiting' },
    ticker: { annualCarryBps: 420 },
    cfg: { carryHurdleBps: 1500 },
  });
  assert.match(carryBelow, /carry=420bps < 1500bps hurdle/);
  assert.doesNotMatch(carryBelow, /4h-breakout/);

  const carryAbove = formatBotTelemetryReason({
    role: 'chinh_carry_2leg',
    sig: null,
    terrain: { reason: '4h-breakout-waiting' },
    ticker: { annualCarryBps: 1850 },
    cfg: { carryHurdleBps: 1500 },
  });
  assert.match(carryAbove, /carry=1850bps >= 1500bps/);

  const carryWithSig = formatBotTelemetryReason({
    role: 'chinh_carry_2leg',
    sig: { reason: 'UTC-8h-funding +$1.20' },
    terrain: { reason: '4h-breakout-waiting' },
    ticker: { annualCarryBps: 1850 },
    cfg: { carryHurdleBps: 1500 },
  });
  assert.equal(carryWithSig, 'UTC-8h-funding +$1.20');

  const kyHold = formatBotTelemetryReason({
    role: 'ky_perp_2way_4h',
    sig: null,
    terrain: { reason: '4h-breakout-waiting' },
    ticker: { annualCarryBps: 420 },
    cfg: {},
  });
  assert.equal(kyHold, '4h-breakout-waiting');

  // 2. queryRecentClosedTrades: returns latest closed trades descending, safe [] on invalid db
  assert.deepEqual(queryRecentClosedTrades(null, 10), []);

  const db = new DatabaseSync(':memory:');
  try {
    ensureBinhPhapSchema(db);
    db.prepare(
      `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
    ).run('tr_old', 'cc-bp-a-ky-btc', 'BTC/USDT', 'buy', 60000, 61000, 0.1, 95.123, 2.5, 1000, 2000, 2000);
    db.prepare(
      `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
    ).run('tr_new', 'cc-bp-a-chinh-sol', 'SOL/USDT', 'sell', 150, 145, 10, 48.5, 1.5, 3000, 5000, 5000);
    db.prepare(
      `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?)`,
    ).run('tr_open', 'cc-bp-a-ky-btc', 'BTC/USDT', 'buy', 62000, null, 0.1, 0, 1.0, 6000, 6000);

    const closed = queryRecentClosedTrades(db, 10);
    assert.equal(closed.length, 2);
    assert.equal(closed[0].id, 'tr_new');
    assert.equal(closed[0].symbol, 'SOL/USDT');
    assert.equal(closed[0].pnlUsd, 48.5);
    assert.equal(closed[0].closedAtMs, 5000);
    assert.equal(closed[1].id, 'tr_old');
    assert.equal(closed[1].pnlUsd, 95.12);
  } finally {
    db.close();
  }
});

test('buildDaemonRunEventSink creates and appends nautilus-run-events.jsonl without INVALID_RUN_ID', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-runevent-sink-'));
  try {
    const sink = buildDaemonRunEventSink(tmpDir);
    const ev = sink.append({ eventType: 'DAEMON_BOOT', tsMs: Date.now(), payload: { mode: 'paper' } });
    assert.equal(ev.botId, 'cashclaw-fleet');
    assert.ok(ev.runId.length > 0);
    assert.equal(ev.seq, 1);

    const logPath = path.join(tmpDir, 'nautilus-run-events.jsonl');
    assert.equal(fs.existsSync(logPath), true);
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.eventType, 'DAEMON_BOOT');
    assert.equal(parsed.botId, 'cashclaw-fleet');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('empty-bots guard returns NO_BOTS_SEEDED telemetry and runs before computeCexWarPosture', () => {
  const sampleClosed = [{ id: 'tr_1', symbol: 'BTC/USDT', pnlUsd: 12.5 }];
  const telemetry = buildEmptyFleetTelemetry({ nowMs: 1_700_000_000_000, recentClosed: sampleClosed });
  assert.deepEqual(telemetry, {
    updatedAtMs: 1_700_000_000_000,
    posture: 'NO_BOTS_SEEDED',
    killSwitchTriggered: false,
    openMtmUsd: 0,
    mtmDdPct: 0,
    equityUsd: 0,
    bots: [],
    recentClosed: sampleClosed,
  });

  const daemonSrc = fs.readFileSync(path.join(__dirname, 'paper-bot-daemon.mjs'), 'utf8');
  const guardIdx = daemonSrc.indexOf('if (bots.length === 0)');
  const warPostureIdx = daemonSrc.indexOf('computeCexWarPosture({');
  assert.ok(guardIdx > 0, 'paper-bot-daemon.mjs must guard bots.length === 0');
  assert.ok(warPostureIdx > 0, 'paper-bot-daemon.mjs must call computeCexWarPosture');
  assert.ok(guardIdx < warPostureIdx, 'bots.length === 0 guard must execute before computeCexWarPosture');
});

test('WarPosture enum mapping, HALTED reduceOnly/funding unblock, and SL priority over overdue funding', async () => {
  const {
    mapWarPostureToTradingState,
    evaluateMetalTradingStateGate,
    recordPaperExecution,
    selectBotTickSignal,
  } = await import('./paper-bot-daemon.mjs');
  const { ensureBinhPhapSchema } = await import('./binh-phap-db.mjs');

  // 1. All 4 cex-war-posture.mjs modes + legacy aliases map deterministically
  assert.equal(mapWarPostureToTradingState('TONG_CONG'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('CHINH_CHIEN'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('TIEN_BINH'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('TAN_CONG'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('ACTIVE'), 'ACTIVE');
  assert.equal(mapWarPostureToTradingState('PHONG_NGU'), 'REDUCING');
  assert.equal(mapWarPostureToTradingState('THU_BINH'), 'REDUCING');
  assert.equal(mapWarPostureToTradingState('REDUCING'), 'REDUCING');
  assert.equal(mapWarPostureToTradingState('AN_BINH'), 'HALTED');
  assert.equal(mapWarPostureToTradingState('HALTED'), 'HALTED');

  // 2. Gate allows reduceOnly under HALTED & REDUCING, blocks new entries under both
  assert.equal(evaluateMetalTradingStateGate('ACTIVE', false).allowed, true);
  assert.equal(evaluateMetalTradingStateGate('REDUCING', false).allowed, false);
  assert.equal(evaluateMetalTradingStateGate('REDUCING', true).allowed, true);
  assert.equal(evaluateMetalTradingStateGate('HALTED', false).allowed, false);
  assert.equal(evaluateMetalTradingStateGate('HALTED', true).allowed, true);

  // 3. recordPaperExecution under AN_BINH/HALTED: blocks open_perp, allows accrue_funding, update_trail, and close_perp
  const db = new DatabaseSync(':memory:');
  try {
    ensureBinhPhapSchema(db);
    db.prepare(
      `INSERT INTO bots (id, user_id, name, strategy, pair, exchange, status, config_json, capital_allocated, capital_used, total_pnl, win_count, loss_count, max_drawdown, total_trades, started_at, created_at, updated_at)
       VALUES ('cc-bp-a-ky-btc', 'usr_local_paper', 'Ky BTC', 'trend', 'BTC/USDT', 'binance', 'paper_test', '{}', 10000, 0, 0, 0, 0, 0, 0, 1, 1, 1)`,
    ).run();

    const bot = { id: 'cc-bp-a-ky-btc', pair: 'BTC/USDT', capital_allocated: 10000 };
    const stateStore = { positions: {}, lastSlAtMs: {} };
    const haltedState = mapWarPostureToTradingState('AN_BINH');
    assert.equal(haltedState, 'HALTED');

    // New entry blocked under HALTED
    const blockedOpen = recordPaperExecution(db, {
      bot,
      signal: { action: 'open_perp', side: 'long', qty: 0.1, feeRate: 0.0005, stopPrice: 48000, tradingState: haltedState },
      ticker: { last: 50000, perpBid: 49995, perpAsk: 50005, perpLast: 50000 },
      stateStore,
    });
    assert.equal(blockedOpen.blocked, true);
    assert.equal(blockedOpen.reason, 'TRADING_STATE_HALTED');

    // Open under CHINH_CHIEN (ACTIVE) succeeds
    const activeState = mapWarPostureToTradingState('CHINH_CHIEN');
    const openRes = recordPaperExecution(db, {
      bot,
      signal: { action: 'open_perp', side: 'long', qty: 0.1, feeRate: 0.0005, stopPrice: 48000, tradingState: activeState, reason: 'open-active' },
      ticker: { last: 50000, perpBid: 49995, perpAsk: 50005, perpLast: 50000 },
      stateStore,
    });
    assert.equal(openRes.blocked, undefined);
    assert.ok(stateStore.positions[bot.id]);

    // Housekeeping accrue_funding & update_trail allowed under HALTED
    const fundRes = recordPaperExecution(db, {
      bot,
      signal: { action: 'accrue_funding', paymentUsd: -1.25, nextFundingMs: 9_999_999_999_999, tradingState: haltedState, reason: 'fund-halted' },
      ticker: { last: 49500, perpLast: 49500 },
      stateStore,
    });
    assert.equal(fundRes.blocked, undefined);
    assert.equal(fundRes.realizedDelta, -1.25);
    assert.equal(stateStore.positions[bot.id].nextFundingMs, 9_999_999_999_999);

    const trailRes = recordPaperExecution(db, {
      bot,
      signal: { action: 'update_trail', extremePrice: 51000, stopPrice: 48500, tradingState: haltedState },
      ticker: { last: 51000, perpLast: 51000 },
      stateStore,
    });
    assert.equal(trailRes.blocked, undefined);
    assert.equal(stateStore.positions[bot.id].stopPrice, 48500);

    // Stop-loss close_perp (reduceOnly) allowed under HALTED
    const closeRes = recordPaperExecution(db, {
      bot,
      signal: { action: 'close_perp', side: 'long', qty: 0.1, feeRate: 0.0005, isStopLoss: true, tradingState: haltedState, reason: 'sl-under-halted' },
      ticker: { last: 48000, perpBid: 47995, perpAsk: 48005, perpLast: 48000 },
      stateStore,
    });
    assert.equal(closeRes.blocked, undefined);
    assert.equal(stateStore.positions[bot.id], undefined);
    assert.ok(stateStore.lastSlAtMs[bot.id] > 0);
  } finally {
    db.close();
  }

  // 4. Overdue nextFundingMs must NEVER starve stop-loss evaluation in selectBotTickSignal
  const candles = Array.from({ length: 65 }, (_, i) => {
    const base = 100 + i * 0.4;
    return { openTime: i * 14_400_000, open: base, high: base + 1.5, low: base - 1.5, close: base + 0.4, volume: 1000 };
  });
  const wpActive = computeCexWarPosture({ equityUsd: 10000, peakEquityUsd: 10000, equityAtUtcMidnight: 10000 });
  const nowMs = 1_700_000_000_000;
  const overduePos = {
    mode: 'perp',
    side: 'long',
    qty: 10,
    avgEntry: 130,
    stopPrice: 124,
    extremePrice: 132,
    nextFundingMs: nowMs - 60_000, // overdue!
  };

  // Price breached stopPrice (122 <= 124) while funding is overdue -> must return close_perp (SL), NOT accrue_funding
  const slSig = selectBotTickSignal({
    role: 'ky_perp_2way_4h',
    cfg: {},
    bot: { id: 'cc-bp-a-ky-btc', capital_allocated: 10000 },
    ticker: { venue: 'binance', last: 122, perpLast: 122, fundingRate8h: 0.0001, annualCarryBps: 100 },
    candles4h: candles,
    recentCarryBps: [],
    terrain: { terrain: 'THONG_DIA', breakoutDir: 'long' },
    fiveSpies: { score: 3, spiesAligned: [] },
    warPosture: wpActive,
    pos: overduePos,
    botEquity: 10000,
    onClosedBar: false,
    nowMs,
  });
  assert.equal(slSig?.action, 'close_perp');
  assert.equal(slSig?.isStopLoss, true);

  // Price safely above stopPrice (131 > 124) while funding is overdue -> emits accrue_funding
  const fundingSig = selectBotTickSignal({
    role: 'ky_perp_2way_4h',
    cfg: {},
    bot: { id: 'cc-bp-a-ky-btc', capital_allocated: 10000 },
    ticker: { venue: 'binance', last: 131, perpLast: 131, fundingRate8h: 0.0001, annualCarryBps: 100 },
    candles4h: candles,
    recentCarryBps: [],
    terrain: { terrain: 'THONG_DIA', breakoutDir: 'long' },
    fiveSpies: { score: 3, spiesAligned: [] },
    warPosture: wpActive,
    pos: overduePos,
    botEquity: 10000,
    onClosedBar: false,
    nowMs,
  });
  assert.equal(fundingSig?.action, 'accrue_funding');
  assert.ok(fundingSig.nextFundingMs > nowMs);
});

test('parseRegimeJson parses clean JSON without incrementing failure counter', () => {
  const before = regimeJsonParseFailureCount();
  const res = parseRegimeJson('{"regime":"trending","confidence":0.82,"note":"clean breakout"}');
  assert.deepEqual(res, {
    regime: 'trending',
    confidence: 0.82,
    note: 'clean breakout',
  });
  assert.equal(regimeJsonParseFailureCount(), before);
});

test('parseRegimeJson strips markdown code fences', () => {
  const before = regimeJsonParseFailureCount();
  const res = parseRegimeJson('```json\n{"regime":"ranging","confidence":0.65,"note":"sideways"}\n```');
  assert.deepEqual(res, {
    regime: 'ranging',
    confidence: 0.65,
    note: 'sideways',
  });
  assert.equal(regimeJsonParseFailureCount(), before);
});

test('parseRegimeJson handles nested braces inside string values', () => {
  const before = regimeJsonParseFailureCount();
  const res = parseRegimeJson('{"regime":"ranging","confidence":0.7,"note":"range {60000, 65000} holding"}');
  assert.deepEqual(res, {
    regime: 'ranging',
    confidence: 0.7,
    note: 'range {60000, 65000} holding',
  });
  assert.equal(regimeJsonParseFailureCount(), before);
});

test('parseRegimeJson extracts JSON surrounded by leading and trailing text', () => {
  const before = regimeJsonParseFailureCount();
  const res = parseRegimeJson(
    'Analysis complete:\n{"regime":"high_vol_halt","confidence":0.91,"note":"vol spike"}\nStand down.',
  );
  assert.deepEqual(res, {
    regime: 'high_vol_halt',
    confidence: 0.91,
    note: 'vol spike',
  });
  assert.equal(regimeJsonParseFailureCount(), before);
});

test('parseRegimeJson clamps out-of-range confidence to [0, 1]', () => {
  const high = parseRegimeJson('{"regime":"trending","confidence":2.5,"note":"over"}');
  assert.equal(high?.confidence, 1);

  const low = parseRegimeJson('{"regime":"trending","confidence":-0.4,"note":"under"}');
  assert.equal(low?.confidence, 0);
});

test('parseRegimeJson returns null and increments failure counter on invalid regime or non-object', () => {
  const startCount = regimeJsonParseFailureCount();

  assert.equal(parseRegimeJson('{"regime":"moonshot","confidence":0.9}'), null);
  assert.equal(regimeJsonParseFailureCount(), startCount + 1);

  assert.equal(parseRegimeJson('["trending"]'), null);
  assert.equal(regimeJsonParseFailureCount(), startCount + 2);

  assert.equal(parseRegimeJson('"trending"'), null);
  assert.equal(regimeJsonParseFailureCount(), startCount + 3);

  assert.equal(parseRegimeJson(''), null);
  assert.equal(regimeJsonParseFailureCount(), startCount + 4);

  assert.equal(parseRegimeJson('not json at all'), null);
  assert.equal(regimeJsonParseFailureCount(), startCount + 5);
});

test('resolveConfig defaults gatewayPort to 8091 and attach-only mode is active by default', () => {
  const cfg = resolveConfig({});
  assert.equal(cfg.gatewayPort, 8091);

  const defaultMode = resolveGatewayMode(cfg, {});
  assert.equal(defaultMode.attachOnly, true);
  assert.equal(defaultMode.standalone, false);
  assert.equal(defaultMode.gatewayPort, 8091);

  const standaloneMode = resolveGatewayMode(cfg, { CASHCLAW_STANDALONE_GATEWAY: '1' });
  assert.equal(standaloneMode.attachOnly, false);
  assert.equal(standaloneMode.standalone, true);
  assert.equal(standaloneMode.gatewayPort, 8091);
});

test('resolveTickerApiKeyFile uses polykitApiKeyFile in attach-only :8091 mode when present', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashclaw-metal-test-'));
  try {
    const ownKeyFile = path.join(tmpDir, 'cashclaw.secret');
    const polykitKeyFile = path.join(tmpDir, 'polykit.secret');
    const cfg = {
      gatewayPort: 8091,
      apiKeyFile: ownKeyFile,
      polykitApiKeyFile: polykitKeyFile,
    };

    // Fallback to own key when polykit key does not exist yet
    assert.equal(resolveTickerApiKeyFile(cfg, {}), ownKeyFile);

    // Prefer polykit key in attach-only :8091 mode when it exists
    fs.writeFileSync(polykitKeyFile, 'pk-test-key\n', { mode: 0o600 });
    assert.equal(resolveTickerApiKeyFile(cfg, {}), polykitKeyFile);

    // Standalone mode always uses CashClaw own key file
    assert.equal(resolveTickerApiKeyFile(cfg, { CASHCLAW_STANDALONE_GATEWAY: '1' }), ownKeyFile);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


