import { describe, expect, it } from 'vitest';
import type { GridBotConfig } from '@/tree/bot/types';
import { runBacktest } from './engine';
import type { Candle } from './ohlcv';
import { runSimulatedBacktest } from './simulated-backtest-engine';

function makeCandles(prices: readonly number[]): Candle[] {
  return prices.map((close, i) => ({
    timestamp: 1_700_000_000_000 + i * 60_000,
    open: i === 0 ? close : prices[i - 1],
    high: Math.max(close, i === 0 ? close : prices[i - 1]) * 1.005,
    low: Math.min(close, i === 0 ? close : prices[i - 1]) * 0.995,
    close,
    volume: 1_000,
  }));
}

const GRID_CONFIG: GridBotConfig = {
  strategy: 'grid',
  symbol: 'BTC/USDT',
  exchange: 'binance',
  mode: 'paper',
  capital: 10_000,
  maxDrawdownPct: 20,
  gridSpacingPct: 2,
  gridLevels: 5,
  capitalPerLevelPct: 10,
  takeProfitPct: 3,
  stopLossPct: 5,
  rebalanceOnFill: true,
};

describe('SimulatedBacktestEngine parity and determinism', () => {
  it('produces byte-identical event streams and verified replay stateHash across identical runs', () => {
    const candles = makeCandles([100, 96, 92, 97, 103, 108, 102, 95, 104]);
    const r1 = runSimulatedBacktest({ config: GRID_CONFIG, candles, botId: 'bot-sim-1', simulationSeed: 77 });
    const r2 = runSimulatedBacktest({ config: GRID_CONFIG, candles, botId: 'bot-sim-1', simulationSeed: 77 });

    expect(r1.stateHash).toBe(r2.stateHash);
    expect(r1.events).toEqual(r2.events);
    expect(r1.total_pnl).toBe(r2.total_pnl);
    expect(r1.replayVerification.ok).toBe(true);
    expect(r1.replayVerification.chainValid).toBe(true);
    expect(r1.replayVerification.stateHash).toBe(r1.stateHash);
    expect(r1.events.length).toBeGreaterThanOrEqual(2);
  });

  it('blocks orders and logs RISK_BLOCKED when CapitalProtectionEngine tradingState is HALTED', () => {
    const candles = makeCandles([100, 95, 91, 98, 105]);
    const res = runSimulatedBacktest({
      config: GRID_CONFIG,
      candles,
      botId: 'bot-halted',
      simulationSeed: 99,
      initialTradingState: 'HALTED',
    });
    expect(res.total_trades).toBe(0);
    expect(res.replayVerification.ok).toBe(true);
    expect(res.riskBlockedCount).toBeGreaterThan(0);
    expect(res.events.some((e) => e.eventType === 'RISK_BLOCKED')).toBe(true);
  });

  it('enforces real position exposure caps via CapitalProtectionEngine', () => {
    const candles = makeCandles([100, 97, 94, 91, 88, 85]);
    const res = runSimulatedBacktest({
      config: { ...GRID_CONFIG, capitalPerLevelPct: 20, gridSpacingPct: 2 },
      candles,
      botId: 'bot-exp',
      simulationSeed: 12,
      protectionConfig: { maxSingleAssetWeightPct: 0.25 },
    });
    expect(res.riskBlockedCount).toBeGreaterThan(0);
    expect(res.replayVerification.ok).toBe(true);
  });

  it('supports opt-in executionEngine: simulated on runBacktest while keeping legacy default intact', () => {
    const candles = makeCandles([100, 96, 92, 98, 104, 109]);
    const legacy = runBacktest({ config: GRID_CONFIG, candles, botId: 'bot-leg' });
    const simulated = runBacktest({
      config: GRID_CONFIG,
      candles,
      botId: 'bot-leg',
      executionEngine: 'simulated',
      simulationSeed: 42,
    });
    expect(legacy.id.startsWith('bt_')).toBe(true);
    expect(simulated.id.startsWith('sim_')).toBe(true);
  });
});
