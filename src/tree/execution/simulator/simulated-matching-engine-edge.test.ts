import { describe, expect, it } from 'vitest';
import {
  FixedLatencyModel,
  MakerTakerFeeModel,
  SeededFillModel,
  SimulatedMatchingEngine,
  type SimulatedBar,
} from './index';

function bar(symbol: string, closeTimeMs: number, close: number, volume: number, extra: Partial<SimulatedBar> = {}): SimulatedBar {
  return {
    symbol,
    openTimeMs: closeTimeMs - 60_000,
    closeTimeMs,
    open: close,
    high: close + 2,
    low: close - 2,
    close,
    volume,
    ...extra,
  };
}

describe('SimulatedMatchingEngine regression invariants', () => {
  it('enforces limitPrice ceiling/floor on marketable LIMIT taker fills with L2 and slippage', () => {
    const engine = new SimulatedMatchingEngine({
      fillModel: new SeededFillModel({ seed: 7, probSlippage: 1, defaultSlippageBps: 50 }),
      feeModel: new MakerTakerFeeModel({ makerFeeBps: 1, takerFeeBps: 5 }),
    });
    engine.processBar(bar('BTC/USDT', 1_000, 100, 100, {
      l2Asks: [{ price: 100.1, size: 1 }, { price: 100.5, size: 5 }],
    }));
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'lim-1', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 3, limitPrice: 100.2 },
    }, 1_000);
    const res = engine.drainInflight(1_000);
    expect(res.fills).toHaveLength(1);
    expect(res.fills[0].quantity).toBe(1);
    expect(res.fills[0].price).toBeLessThanOrEqual(100.2);
    expect(res.restingOrderCount).toBe(1);
  });

  it('tracks usedBarVolume independently per symbol across multi-symbol bars', () => {
    const engine = new SimulatedMatchingEngine({
      fillModel: new SeededFillModel({ seed: 11, maxParticipationRate: 0.1 }),
    });
    engine.processBar(bar('BTC/USDT', 1_000, 100, 10));
    engine.processBar(bar('ETH/USDT', 1_000, 50, 100));
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'eth-1', symbol: 'ETH/USDT', side: 'BUY', type: 'MARKET', quantity: 10 },
    }, 1_000);
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'btc-1', symbol: 'BTC/USDT', side: 'BUY', type: 'MARKET', quantity: 1 },
    }, 1_000);
    const res = engine.drainInflight(1_000);
    expect(res.fills.find((f) => f.symbol === 'ETH/USDT')?.quantity).toBe(10);
    expect(res.fills.find((f) => f.symbol === 'BTC/USDT')?.quantity).toBe(1);
  });

  it('stamps causal drainInflight timestamp and rejects non-monotonic timestamps', () => {
    const engine = new SimulatedMatchingEngine({
      latencyModel: new FixedLatencyModel({ submitLatencyMs: 500 }),
    });
    engine.processBar(bar('BTC/USDT', 2_000, 100, 100));
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'mkt-1', symbol: 'BTC/USDT', side: 'BUY', type: 'MARKET', quantity: 1 },
    }, 2_000);
    const res = engine.drainInflight(2_500);
    expect(res.fills).toHaveLength(1);
    expect(res.fills[0].timestampMs).toBe(2_500);
    expect(res.acceptedOrders[0].acceptedAtMs).toBe(2_500);
    expect(() => engine.drainInflight(2_400)).toThrow('NON_MONOTONIC_DRAIN_TIME');
    expect(() => engine.enqueueCommand({ kind: 'CANCEL', orderId: 'mkt-1' }, 2_400)).toThrow('NON_MONOTONIC_COMMAND_TIME');
  });

  it('modifies resting order price and triggers immediate fill when crossing', () => {
    const engine = new SimulatedMatchingEngine();
    engine.processBar(bar('BTC/USDT', 1_000, 100, 100));
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'mod-1', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 2, limitPrice: 95 },
    }, 1_000);
    expect(engine.drainInflight(1_000).fills).toHaveLength(0);
    engine.enqueueCommand({ kind: 'MODIFY', orderId: 'mod-1', newLimitPrice: 100 }, 1_000);
    const modRes = engine.drainInflight(1_000);
    expect(modRes.fills).toHaveLength(1);
    expect(modRes.fills[0].price).toBeLessThanOrEqual(100);
  });
});
