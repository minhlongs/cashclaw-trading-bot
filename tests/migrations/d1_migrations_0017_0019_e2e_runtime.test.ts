import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@/lib/db/types';

let activeCloudflareEnvDb: D1Database | null = null;
vi.mock('@opennextjs/cloudflare', () => ({
  getCloudflareContext: () => ({ env: { DB: activeCloudflareEnvDb } }),
}));

import { CloudSchedulerCoordinator } from '@/ee/scheduler/cloud-scheduler-coordinator';
import { botCreateHandler } from '@/forest/api/handlers/bot-create';
import { RETAIL_SANDBOX_WARNING } from '@/forest/api/handlers/bot-strategy-guard';
import { hydrateFromD1 } from '@/forest/bot/d1-hydration';
import { getBotManager, resetBotManager, type StrategyType } from '@/tree/bot';
import { restoreEngineFromDurableState } from '@/tree/bot/bot-ledger-hydration';
import { PaperOrderLifecycleEngine } from '@/tree/execution/lifecycle';
import {
  BASE_UNITS_PER_ASSET,
  D1AtomicLedgerBatcher,
  MICRO_USD_PER_USD,
  MicroDoubleEntryLedger,
  ZERO_BIGINT,
  applyLegsToBalances,
  createZeroAccountBalances,
  type AtomicLedgerCommitStep,
  type JournalEntry,
} from '@/tree/ledger';
import { scheduled } from '@/worker-cron';
import { createFullChainD1Harness } from './d1-full-chain-harness';

function buildCommitSteps(entries: readonly JournalEntry[]): AtomicLedgerCommitStep[] {
  let running = createZeroAccountBalances();
  const steps: AtomicLedgerCommitStep[] = [];
  for (const entry of entries) {
    const nextBalances = applyLegsToBalances(running, entry.legs);
    let cashCredit = ZERO_BIGINT;
    for (const leg of entry.legs) {
      if (leg.account === 'CASH_AVAILABLE' && leg.direction === 'CREDIT') {
        cashCredit += leg.amountMicroUsd;
      }
    }
    steps.push({
      entry,
      nextBalances,
      requiredCashMicroUsd: cashCredit,
    });
    running = nextBalances;
  }
  return steps;
}

describe('Supreme Command #13 — Phase 4 End-to-End Runtime Integration on Full 0001..0019 D1 Schema', () => {
  beforeEach(() => {
    activeCloudflareEnvDb = null;
    resetBotManager();
  });

  afterEach(() => {
    activeCloudflareEnvDb = null;
    resetBotManager();
  });

  it('4.1 Bot Creation & Strategy Guard — persists verified h3_maker, blocks H1/H2 & tampered specs, and tags retail sandbox strategies', async () => {
    const h = createFullChainD1Harness(19);
    activeCloudflareEnvDb = h.db;
    h.sqlite.exec("INSERT INTO users (id, email, created_at, updated_at) VALUES ('u_e2e', 'e2e@cashclaw.test', 1700000000, 1700000000)");
    getBotManager({ getD1Database: () => h.db });

    // 1. Verified h3_maker passes Ed25519 signature check and persists via real insertBot SQL to D1 bots table
    const h3Res = await botCreateHandler(
      {
        id: 'bot_h3_verified',
        name: 'H3 Delta Neutral Maker',
        strategy: 'h3_maker',
        pair: 'BTC/USDT',
        exchange: 'binance',
        capital: 10_000,
      },
      'u_e2e',
    );
    expect(h3Res.ok).toBe(true);
    expect(h3Res.data?.verificationTier).toBe('PAPER_FORWARD_ELIGIBLE');
    expect(h3Res.data?.specSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(h3Res.data?.warning).toBeUndefined();

    const h3Row = h.sqlite
      .prepare('SELECT id, user_id, strategy, status, config_json FROM bots WHERE id = ?')
      .get('bot_h3_verified') as { id: string; user_id: string; strategy: string; status: string; config_json: string };
    expect(h3Row.strategy).toBe('h3_maker');
    expect(h3Row.user_id).toBe('u_e2e');
    expect(JSON.parse(h3Row.config_json).specSha256).toBe(h3Res.data?.specSha256);

    // 2. Archived / falsified H1 & H2 families blocked with 403 STRATEGY_ARCHIVED_FALSIFIED and zero D1 writes
    const h1Res = await botCreateHandler({
      id: 'bot_h1_blocked',
      name: 'Archived H1',
      strategy: 'H1' as unknown as StrategyType,
      pair: 'BTC/USDT',
      exchange: 'binance',
      capital: 5_000,
    });
    expect(h1Res.ok).toBe(false);
    expect(h1Res.status).toBe(403);
    expect(h1Res.code).toBe('STRATEGY_ARCHIVED_FALSIFIED');

    const h2Res = await botCreateHandler({
      id: 'bot_h2_blocked',
      name: 'Archived H2',
      strategy: 'H2' as unknown as StrategyType,
      pair: 'ETH/USDT',
      exchange: 'binance',
      capital: 5_000,
    });
    expect(h2Res.ok).toBe(false);
    expect(h2Res.status).toBe(403);
    expect(h2Res.code).toBe('STRATEGY_ARCHIVED_FALSIFIED');

    // 3. Tampered signature artifact blocked fail-closed with 403 SPEC_VERIFICATION_FAILED
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc13-tampered-sig-'));
    const badSigPath = path.join(tmpDir, 'bad.sig');
    fs.writeFileSync(badSigPath, Buffer.alloc(64, 0xaa).toString('base64'));
    try {
      const tamperedRes = await botCreateHandler(
        {
          id: 'bot_h3_tampered',
          name: 'Tampered H3',
          strategy: 'h3_maker',
          pair: 'BTC/USDT',
          exchange: 'binance',
          capital: 10_000,
        },
        'u_e2e',
        { specSigPath: badSigPath },
      );
      expect(tamperedRes.ok).toBe(false);
      expect(tamperedRes.status).toBe(403);
      expect(tamperedRes.code).toBe('SPEC_VERIFICATION_FAILED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. Retail sandbox strategies persist with UNVERIFIED_RETAIL_SANDBOX warning
    const gridRes = await botCreateHandler(
      {
        id: 'bot_grid_sandbox',
        name: 'Retail Grid',
        strategy: 'grid',
        pair: 'BTC/USDT',
        exchange: 'binance',
        capital: 2_500,
      },
      'u_e2e',
    );
    expect(gridRes.ok).toBe(true);
    expect(gridRes.data?.verificationTier).toBe('UNVERIFIED_RETAIL_SANDBOX');
    expect(gridRes.data?.warning).toBe(RETAIL_SANDBOX_WARNING);

    const botCount = h.sqlite.prepare('SELECT COUNT(*) AS cnt FROM bots').get() as { cnt: number };
    expect(Number(botCount.cnt)).toBe(2);
    expect(h.integrityCheck()).toBe('ok');
    expect(h.foreignKeyCheck()).toEqual([]);
  });

  it('4.2 & 4.3 Paper Ledger, Order Intents, Batch Rollback & Cold-Start Multi-Symbol Leveraged Hydration', async () => {
    const h = createFullChainD1Harness(19);
    activeCloudflareEnvDb = h.db;
    const botId = 'bot_h3_coldstart';
    const fencingToken = 1;

    // Seed active h3_maker bot in D1 bots table
    h.sqlite.exec(`
      INSERT INTO users (id, email, created_at, updated_at) VALUES ('u_quant', 'quant@cashclaw.test', 1700000000, 1700000000);
      INSERT INTO bots (
        id, user_id, name, strategy, pair, exchange, status, config_json,
        capital_allocated, capital_used, total_pnl, win_count, loss_count,
        max_drawdown, total_trades, started_at, created_at, updated_at
      ) VALUES (
        '${botId}', 'u_quant', 'H3 ColdStart Bot', 'h3_maker', 'BTC/USDT', 'binance', 'paper_test',
        '{"name":"H3 ColdStart Bot","symbol":"BTC/USDT","exchange":"binance","mode":"paper","capital":25000,"maxDrawdownPct":6.5,"strategy":"h3_maker","lookbackDays":30,"entryAnnualBps":700,"exitAnnualBps":200,"maxGrossLeverage":1.5,"universe":["BTC/USDT","ETH/USDT"],"verificationTier":"VERIFIED_PAPER_FORWARD","specSha256":"abc123"}',
        25000, 12000, 45.5, 3, 0, 0.4, 3, 1700000100, 1700000050, 1700000200
      );
    `);

    const batcher = new D1AtomicLedgerBatcher(h.db);
    await batcher.initializeBotAccount(botId, 1700000100, fencingToken);

    const ledger = new MicroDoubleEntryLedger(botId, fencingToken);
    const engine = new PaperOrderLifecycleEngine({ botId, ledger });

    // Deposit $25,000.00 (25_000_000_000 micro-USD)
    const dep = ledger.depositCapital('ev_dep_1', BigInt(25_000) * MICRO_USD_PER_USD, 1700000101);
    expect(dep.ok).toBe(true);
    if (!dep.ok) throw new Error(dep.error);

    // Submit spot long limit order (0.10 BTC @ $60,000 = $6,000 margin @ 1x) + partial fill (0.04 BTC)
    const subSpot = engine.submitOrder({
      idempotencyKey: 'coid_spot_1',
      symbol: 'BTC/USDT',
      side: 'buy',
      type: 'limit',
      quantityBase: BASE_UNITS_PER_ASSET / BigInt(10),
      priceMicroUsd: BigInt(60_000) * MICRO_USD_PER_USD,
      marginRateBps: BigInt(10_000),
      nowMs: 1700000102,
    });
    expect(subSpot.ok).toBe(true);
    if (!subSpot.ok) throw new Error(subSpot.error);

    // Persist pre-dispatch pending intent first
    const preIntentRes = await batcher.writePendingOrderIntent(botId, fencingToken, {
      clientOrderId: 'coid_spot_1',
      symbol: 'BTC/USDT',
      side: 'buy',
      orderType: 'limit',
      quantityBase: BASE_UNITS_PER_ASSET / BigInt(10),
      filledQtyBase: ZERO_BIGINT,
      limitPriceMicroUsd: BigInt(60_000) * MICRO_USD_PER_USD,
      reservedMarginMicroUsd: BigInt(6_000) * MICRO_USD_PER_USD,
      reduceOnly: false,
      lifecycleState: 'PENDING_INTENT',
      createdAtMs: 1700000102,
      updatedAtMs: 1700000102,
    });
    expect(preIntentRes.ok).toBe(true);

    const fillSpot = engine.applyFillEvent({
      fillEventId: 'fill_spot_partial_1',
      clientOrderId: 'coid_spot_1',
      seq: 1,
      fillQtyBase: (BASE_UNITS_PER_ASSET * BigInt(4)) / BigInt(100),
      fillPriceMicroUsd: BigInt(60_000) * MICRO_USD_PER_USD,
      feeMicroUsd: BigInt(480_000),
      timestampMs: 1700000105,
    });
    expect(fillSpot.ok).toBe(true);

    // Submit & fully fill 5x leveraged short perp hedge (0.04 BTC @ $60,300, marginRateBps = 2_000 -> $482.40 margin)
    const subPerp = engine.submitOrder({
      idempotencyKey: 'coid_perp_hedge_2',
      symbol: 'BTC/USDT:USDT',
      side: 'sell',
      type: 'limit',
      quantityBase: (BASE_UNITS_PER_ASSET * BigInt(4)) / BigInt(100),
      priceMicroUsd: BigInt(60_300) * MICRO_USD_PER_USD,
      marginRateBps: BigInt(2_000),
      nowMs: 1700000106,
    });
    expect(subPerp.ok).toBe(true);

    const fillPerp = engine.applyFillEvent({
      fillEventId: 'fill_perp_full_2',
      clientOrderId: 'coid_perp_hedge_2',
      seq: 1,
      fillQtyBase: (BASE_UNITS_PER_ASSET * BigInt(4)) / BigInt(100),
      fillPriceMicroUsd: BigInt(60_300) * MICRO_USD_PER_USD,
      feeMicroUsd: BigInt(241_200),
      timestampMs: 1700000108,
    });
    expect(fillPerp.ok).toBe(true);

    const sheetBeforeCommit = ledger.getBalanceSheet();
    expect(sheetBeforeCommit.balanced).toBe(true);
    expect(sheetBeforeCommit.discrepancyMicroUsd).toBe(ZERO_BIGINT);

    const steps = buildCommitSteps(ledger.getJournalEntries());
    const spotOrd = engine.getOrder('coid_spot_1')!;
    const perpOrd = engine.getOrder('coid_perp_hedge_2')!;
    const orderUpserts = [
      {
        clientOrderId: spotOrd.clientOrderId,
        symbol: spotOrd.symbol,
        side: spotOrd.side,
        orderType: spotOrd.type,
        quantityBase: spotOrd.effectiveQtyBase,
        filledQtyBase: spotOrd.filledQtyBase,
        limitPriceMicroUsd: spotOrd.priceMicroUsd,
        reservedMarginMicroUsd: spotOrd.reservedMicroUsd,
        reduceOnly: spotOrd.reduceOnly,
        lifecycleState: 'PARTIALLY_FILLED' as const,
        createdAtMs: spotOrd.createdAtMs,
        updatedAtMs: spotOrd.updatedAtMs,
      },
      {
        clientOrderId: perpOrd.clientOrderId,
        symbol: perpOrd.symbol,
        side: perpOrd.side,
        orderType: perpOrd.type,
        quantityBase: perpOrd.effectiveQtyBase,
        filledQtyBase: perpOrd.filledQtyBase,
        limitPriceMicroUsd: perpOrd.priceMicroUsd,
        reservedMarginMicroUsd: perpOrd.reservedMicroUsd,
        reduceOnly: perpOrd.reduceOnly,
        lifecycleState: 'FILLED' as const,
        createdAtMs: perpOrd.createdAtMs,
        updatedAtMs: perpOrd.updatedAtMs,
      },
    ];

    // Inject mid-batch fault on statement index 3 and prove 100% atomic rollback across ALL tables
    h.fault.failMidBatchAtIndex = 3;
    h.fault.failMidBatchMessage = 'SQLITE_CONSTRAINT_CHECK: simulated mid-batch failure';

    const abortedCommit = await batcher.commitAtomicGroup({
      botId,
      expectedVersion: 0,
      fencingToken,
      steps,
      orderUpserts,
      positions: ledger.getAllPositions(),
    });
    expect(abortedCommit.ok).toBe(false);

    const rolledBackState = await batcher.loadDurableBotState(botId);
    expect(rolledBackState).not.toBeNull();
    expect(rolledBackState!.version).toBe(0);
    expect(rolledBackState!.processedEventHashes).toEqual([]);
    expect(rolledBackState!.positions).toEqual([]);
    expect(rolledBackState!.orderIntents[0]?.lifecycleState).toBe('PENDING_INTENT');

    // Now commit the entire multi-step group atomically via db.batch()
    const cleanCommit = await batcher.commitAtomicGroup({
      botId,
      expectedVersion: 0,
      fencingToken,
      steps,
      orderUpserts,
      positions: ledger.getAllPositions(),
    });
    expect(cleanCommit.ok).toBe(true);

    // 4.3 COLD-START EVICTION & REHYDRATION: Tear down all in-memory state and restore from D1
    resetBotManager();
    const coldBotManager = getBotManager({ getD1Database: () => h.db });
    await hydrateFromD1('u_quant');

    const hydratedBot = coldBotManager.getBot(botId);
    expect(hydratedBot).toBeDefined();
    expect(hydratedBot?.getConfig().strategy).toBe('h3_maker');
    expect(hydratedBot?.getSnapshot().status).toBe('running');
    expect(hydratedBot?.getSnapshot().totalTrades).toBe(3);

    const coldBatcher = new D1AtomicLedgerBatcher(h.db);
    const loadedDurable = await coldBatcher.loadDurableBotState(botId);
    expect(loadedDurable).not.toBeNull();
    expect(loadedDurable!.hasDurablePositionsTable).toBe(true);

    const coldLedger = new MicroDoubleEntryLedger(botId, 0);
    const coldEngine = new PaperOrderLifecycleEngine({ botId, ledger: coldLedger });
    restoreEngineFromDurableState(coldEngine, loadedDurable!);

    // Exact parity across balances, multi-symbol leveraged positions, open orders, and processed event hashes
    expect(coldLedger.getVersion()).toBe(ledger.getVersion());
    expect(coldLedger.getAccountBalances()).toEqual(ledger.getAccountBalances());
    expect(coldLedger.getPosition('BTC/USDT')).toEqual(ledger.getPosition('BTC/USDT'));
    expect(coldLedger.getPosition('BTC/USDT:USDT')).toEqual(ledger.getPosition('BTC/USDT:USDT'));
    expect(coldLedger.getPosition('BTC/USDT:USDT').openMarginMicroUsd).toBe(BigInt(482_400_000));
    expect(coldEngine.getOrder('coid_spot_1')?.state).toBe('partially_filled');
    expect(coldEngine.getOrder('coid_spot_1')?.remainingQtyBase).toBe((BASE_UNITS_PER_ASSET * BigInt(6)) / BigInt(100));

    // Replaying an already-committed event_hash after cold restart fails closed
    const replayDep = coldLedger.depositCapital('ev_dep_1', BigInt(1_000_000), 1700000999);
    expect(replayDep.ok).toBe(false);
    if (!replayDep.ok) expect(replayDep.error).toContain('DUPLICATE_EVENT');
  });

  it('4.4 Scheduler Bot Leases & Cron Mutual Exclusion — enforces CAS mutual exclusion, monotonic fencing tokens, and zombie write rejection', async () => {
    const h = createFullChainD1Harness(19);
    const botId = 'bot_leased_1';

    const coordA = new CloudSchedulerCoordinator(h.db);
    const coordB = new CloudSchedulerCoordinator(h.db);
    const batcher = new D1AtomicLedgerBatcher(h.db);
    await batcher.initializeBotAccount(botId, 1700000000, 0);

    // 1. Isolate A acquires lease -> fencingToken = 1
    const leaseA = await coordA.acquireDurableTickLease({
      botId,
      workspaceId: 'ws_prod',
      isolateId: 'isolate-A',
      nowMs: 1700000000,
      leaseDurationMs: 55_000,
    });
    expect(leaseA.ok).toBe(true);
    if (!leaseA.ok) throw new Error(leaseA.error);
    expect(leaseA.data.fencingToken).toBe(1);

    // 2. Concurrent Isolate B before expiry is rejected with DUPLICATE_TICK_GUARD
    const concurrentB = await coordB.acquireDurableTickLease({
      botId,
      workspaceId: 'ws_prod',
      isolateId: 'isolate-B',
      nowMs: 1700000020,
      leaseDurationMs: 55_000,
    });
    expect(concurrentB.ok).toBe(false);
    if (!concurrentB.ok) expect(concurrentB.error).toContain('DUPLICATE_TICK_GUARD');

    // 3. After lease expiry (t = +56s), Isolate B acquires takeover cleanly -> fencingToken = 2
    const takeoverB = await coordB.acquireDurableTickLease({
      botId,
      workspaceId: 'ws_prod',
      isolateId: 'isolate-B',
      nowMs: 1700056000,
      leaseDurationMs: 55_000,
    });
    expect(takeoverB.ok).toBe(true);
    if (!takeoverB.ok) throw new Error(takeoverB.error);
    expect(takeoverB.data.fencingToken).toBe(2);

    // 4. Stale zombie Isolate A (fencingToken = 1) is fenced out on both intent writes and atomic batch commits
    const zombieIntent = await batcher.writePendingOrderIntent(botId, 1, {
      clientOrderId: 'zombie_order_1',
      symbol: 'BTC/USDT',
      side: 'buy',
      orderType: 'limit',
      quantityBase: BASE_UNITS_PER_ASSET,
      filledQtyBase: ZERO_BIGINT,
      limitPriceMicroUsd: BigInt(50_000) * MICRO_USD_PER_USD,
      reservedMarginMicroUsd: BigInt(50_000) * MICRO_USD_PER_USD,
      reduceOnly: false,
      lifecycleState: 'OPEN',
      createdAtMs: 1700056001,
      updatedAtMs: 1700056001,
    });
    expect(zombieIntent.ok).toBe(false);
    if (!zombieIntent.ok) expect(zombieIntent.error).toContain('STALE_FENCING_TOKEN_ON_INTENT');

    const zombieLedger = new MicroDoubleEntryLedger(botId, 1);
    const zombieDep = zombieLedger.depositCapital('zombie_ev_1', BigInt(100) * MICRO_USD_PER_USD, 1700056002);
    expect(zombieDep.ok).toBe(true);
    if (!zombieDep.ok) throw new Error(zombieDep.error);

    const zombieBatch = await batcher.commitAtomicGroup({
      botId,
      expectedVersion: 0,
      fencingToken: 1,
      steps: buildCommitSteps([zombieDep.data]),
    });
    expect(zombieBatch.ok).toBe(false);

    // Active Isolate B (fencingToken = 2) succeeds cleanly
    const validLedgerB = new MicroDoubleEntryLedger(botId, 2);
    const validDepB = validLedgerB.depositCapital('valid_ev_b2', BigInt(500) * MICRO_USD_PER_USD, 1700056005);
    expect(validDepB.ok).toBe(true);
    if (!validDepB.ok) throw new Error(validDepB.error);

    const validBatchB = await batcher.commitAtomicGroup({
      botId,
      expectedVersion: 0,
      fencingToken: 2,
      steps: buildCommitSteps([validDepB.data]),
    });
    expect(validBatchB.ok).toBe(true);

    // Verify Worker scheduled() cron entrypoint runs cleanly against full 0001..0019 D1 without throwing
    const mockCtx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as Parameters<typeof scheduled>[2];
    await expect(
      scheduled(
        { cron: '* * * * *', scheduledTime: 1700120000 },
        { DB: h.db, MICRO_INGEST_SYMBOLS: '', ASSETS: { fetch: async () => new Response('ok') } },
        mockCtx,
      ),
    ).resolves.toBeUndefined();
  });
});
