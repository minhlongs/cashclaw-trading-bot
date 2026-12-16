/**
 * Deterministic SimulatedBacktestEngine (Backtest <-> Paper Parity Harness).
 * Runs strategies over OHLCV bars through SimulatedClock -> CapitalProtectionEngine
 * -> OrderEmulator -> PaperOrderLifecycleEngine -> SimulatedMatchingEngine
 * -> MicroDoubleEntryLedger -> InMemoryRunEventLog -> replayAndVerify().
 */

import type { BotConfig, GridBotConfig, MeanRevBotConfig, VolatilityDcaBotConfig } from '@/tree/bot/types';
import { GridStrategy } from '@/tree/bot/strategies/grid';
import { MeanRevStrategy } from '@/tree/bot/strategies/mean-reversion';
import { VolatilityDcaStrategy } from '@/tree/bot/strategies/volatility-dca';
import type { Ticker } from '@/tree/exchange/types';
import { SimulatedClock } from '@/tree/execution/clock';
import { OrderEmulator } from '@/tree/execution/emulator';
import { PaperOrderLifecycleEngine } from '@/tree/execution/lifecycle/paper-order-lifecycle-engine';
import {
  FixedLatencyModel,
  MakerTakerFeeModel,
  SeededFillModel,
  SimulatedMatchingEngine,
  type BarPathMode,
  type SimulatedBar,
} from '@/tree/execution/simulator';
import { MICRO_USD_PER_USD, MicroDoubleEntryLedger } from '@/tree/ledger';
import { CapitalProtectionEngine, type ProtectionEngineConfig, type TradingState } from '@/tree/protection';
import {
  computeExecutionStateHash,
  InMemoryRunEventLog,
  replayAndVerify,
  type ReplayVerificationResult,
  type RunEvent,
} from '../flight-recorder';
import { buildEquity, buildTradesFromFills, computeSharpe } from './metrics';
import { SimulatedStrategyBridge } from './simulated-backtest-bridge';
import type { BacktestResult, RunBacktestOptions } from './types';

export interface SimulatedBacktestOptions extends RunBacktestOptions {
  readonly simulationSeed?: number;
  readonly barPathMode?: BarPathMode;
  readonly submitLatencyMs?: number;
  readonly protectionConfig?: Partial<ProtectionEngineConfig>;
  readonly initialTradingState?: TradingState;
}

export interface SimulatedBacktestResult extends BacktestResult {
  readonly runId: string;
  readonly stateHash: string;
  readonly events: readonly RunEvent[];
  readonly replayVerification: ReplayVerificationResult;
  readonly riskBlockedCount: number;
  readonly ledgerEquityMicroUsd: string;
}

function createStrategy(
  config: BotConfig,
  bridge: SimulatedStrategyBridge,
): GridStrategy | MeanRevStrategy | VolatilityDcaStrategy {
  if (config.strategy === 'grid') return new GridStrategy(config as GridBotConfig, bridge);
  if (config.strategy === 'mean_reversion') return new MeanRevStrategy(config as MeanRevBotConfig, bridge);
  if (config.strategy === 'volatility_dca') return new VolatilityDcaStrategy(config as VolatilityDcaBotConfig, bridge);
  throw new Error(`Unsupported backtest strategy: ${config.strategy}`);
}

export function runSimulatedBacktest(opts: SimulatedBacktestOptions): SimulatedBacktestResult {
  const { config, candles, feePct = 0.1, slippagePct = 0.05, initialCapital, botId } = opts;
  if (candles.length < 2) throw new Error(`Not enough candles: ${candles.length}`);

  const capital = initialCapital ?? config.capital;
  const seed = opts.simulationSeed ?? 42;
  const runId = `sim_${botId}_${candles[0].timestamp}_${seed}`;
  const startMs = Math.trunc(candles[0].timestamp);

  const clock = new SimulatedClock(startMs);
  const ledger = new MicroDoubleEntryLedger(botId);
  const initCapMicro = BigInt(Math.max(1, Math.round(capital * Number(MICRO_USD_PER_USD))));
  ledger.depositCapital(`replay_init_${runId}`, initCapMicro, startMs);

  const lifecycle = new PaperOrderLifecycleEngine({ botId, ledger });
  const protection = new CapitalProtectionEngine({
    maxSingleOrderNotionalPct: 0.25,
    maxSingleAssetWeightPct: 0.25,
    maxGrossLeverage: 1.5,
    ...opts.protectionConfig,
  });
  if (opts.initialTradingState) protection.setTradingState(opts.initialTradingState);

  const emulator = new OrderEmulator();
  const feeBps = feePct * 100;
  const matching = new SimulatedMatchingEngine({
    pathMode: opts.barPathMode ?? 'ADAPTIVE',
    fillModel: new SeededFillModel({
      seed,
      probFillOnLimit: 1,
      probSlippage: slippagePct > 0 ? 1 : 0,
      defaultSlippageBps: slippagePct * 100,
    }),
    latencyModel: new FixedLatencyModel({ submitLatencyMs: opts.submitLatencyMs ?? 0 }),
    feeModel: new MakerTakerFeeModel({ makerFeeBps: feeBps, takerFeeBps: feeBps }),
  });

  const eventLog = new InMemoryRunEventLog(runId, botId, 'ts_backtest');
  eventLog.append({
    eventType: 'RUN_STARTED',
    tsMs: startMs,
    payload: { initialCapitalMicroUsd: initCapMicro.toString(), seed, symbol: config.symbol, strategy: config.strategy },
  });

  const bridge = new SimulatedStrategyBridge({
    botId, strategyId: config.strategy, symbol: config.symbol,
    clock, protection, emulator, lifecycle, ledger, matching, eventLog,
  });
  const strategy = createStrategy(config, bridge);
  strategy.start(candles[0].close);

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const closeMs = Math.trunc(c.timestamp);
    if (closeMs > clock.nowMs()) clock.setTimeMs(closeMs);
    const bar: SimulatedBar = {
      symbol: config.symbol,
      openTimeMs: i > 0 ? Math.trunc(candles[i - 1].timestamp) : closeMs,
      closeTimeMs: closeMs,
      open: c.open, high: c.high, low: c.low, close: c.close, volume: Math.max(1, c.volume),
    };
    bridge.setBarContext(bar, i);
    let phase1Count = 0;
    const step = matching.stepBar(bar, (ctx) => {
      phase1Count = ctx.phase1Fills.length;
      bridge.applySimulatedFills(ctx.phase1Fills);
      bridge.processEmulatorTick(c.close, closeMs);
      const ticker: Ticker = {
        symbol: config.symbol, last: c.close, bid: c.close, ask: c.close,
        high24h: c.high, low24h: c.low, volume24h: c.volume, timestamp: closeMs,
      };
      strategy.onTicker(ticker);
      return bridge.drainPendingCommands();
    });
    bridge.reconcileRejectionsAndCancels(step.rejectedCommands, step.cancelledOrderIds, closeMs);
    bridge.applySimulatedFills(step.fills.slice(phase1Count));
  }

  const endMs = clock.nowMs();
  const stateHash = computeExecutionStateHash(ledger, lifecycle);
  eventLog.append({ eventType: 'RUN_COMPLETED', tsMs: endMs, payload: { expectedStateHash: stateHash } });
  const events = eventLog.getEvents();
  const replayVerification = replayAndVerify(events, stateHash);

  const trades = buildTradesFromFills(bridge.fills, feePct, capital);
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const winRate = trades.length ? wins.length / trades.length : 0;
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const equityCurve = buildEquity(capital, candles, trades);
  const maxDrawdown = equityCurve.length ? Math.max(...equityCurve.map((e) => e.drawdownPct)) : 0;
  const sharpe = computeSharpe(equityCurve);

  return {
    id: runId, runId, bot_id: botId, strategy: config.strategy, pair: config.symbol, exchange: config.exchange,
    start_date: candles[0].timestamp, end_date: candles[candles.length - 1].timestamp,
    total_trades: trades.length, win_count: wins.length, loss_count: losses.length,
    win_rate: Number(winRate.toFixed(4)), total_pnl: Number(totalPnl.toFixed(2)),
    max_drawdown: Number(maxDrawdown.toFixed(2)), sharpe_ratio: Number(sharpe.toFixed(4)) || null,
    params_json: JSON.stringify(config), equity_curve_json: equityCurve, trades_json: trades,
    created_at: endMs, stateHash, events, replayVerification,
    riskBlockedCount: bridge.riskBlockedCount,
    ledgerEquityMicroUsd: ledger.getBalanceSheet().equityMicroUsd.toString(),
  };
}
