import { describe, expect, it } from 'vitest';
import { calculateOrderBookExecution } from '../../exchange/simulator/slippage-model';
import {
  buildBarOhlcPath,
  FixedLatencyModel,
  MakerTakerFeeModel,
  SeededFillModel,
  SimulatedMatchingEngine,
  type SimulatedBar,
  type SimulatedCommand,
} from './index';

function makeBar(overrides: Partial<SimulatedBar> = {}): SimulatedBar {
  return {
    symbol: 'BTC/USDT',
    open: 100,
    high: 110,
    low: 90,
    close: 105,
    volume: 10,
    openTimeMs: 1_000,
    closeTimeMs: 2_000,
    ...overrides,
  };
}

describe('SimulatedMatchingEngine', () => {
  it('produces byte-identical fills and resting book state for identical seeds and bars', () => {
    const bars: SimulatedBar[] = [
      makeBar({ open: 100, high: 104, low: 96, close: 100, volume: 10, openTimeMs: 1_000, closeTimeMs: 2_000 }),
      makeBar({ open: 100, high: 105, low: 95, close: 102, volume: 8, openTimeMs: 2_000, closeTimeMs: 3_000 }),
      makeBar({ open: 102, high: 108, low: 94, close: 99, volume: 12, openTimeMs: 3_000, closeTimeMs: 4_000 }),
    ];

    const run = () => {
      const engine = new SimulatedMatchingEngine({
        pathMode: 'ADAPTIVE',
        fillModel: new SeededFillModel({
          seed: 1337,
          probFillOnLimit: 0.6,
          probSlippage: 0.7,
          defaultSlippageBps: 10,
          maxParticipationRate: 0.5,
        }),
        latencyModel: new FixedLatencyModel({ submitLatencyMs: 250, cancelLatencyMs: 250 }),
        feeModel: new MakerTakerFeeModel({ makerFeeBps: 2, takerFeeBps: 5 }),
      });

      const steps = bars.map((bar, idx) =>
        engine.stepBar(bar, (): readonly SimulatedCommand[] => {
          if (idx === 0) {
            return [
              { kind: 'SUBMIT', order: { orderId: 'lim-buy', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 6, limitPrice: 95 } },
              { kind: 'SUBMIT', order: { orderId: 'mkt-sell', symbol: 'BTC/USDT', side: 'SELL', type: 'MARKET', quantity: 2 } },
            ];
          }
          if (idx === 1) {
            return [
              { kind: 'SUBMIT', order: { orderId: 'lim-sell', symbol: 'BTC/USDT', side: 'SELL', type: 'LIMIT', quantity: 5, limitPrice: 108 } },
            ];
          }
          return [];
        }),
      );
      return JSON.stringify({ steps, resting: engine.getRestingOrders(), inflight: engine.getInflightCommands() });
    };

    expect(run()).toBe(run());
  });

  it('distinguishes OHLC, OLHC, and ADAPTIVE intrabar path ordering and timestamps fills at bar close', () => {
    const barCloseToLow = makeBar({ open: 100, high: 112, low: 97, close: 105, closeTimeMs: 5_000 });
    const barCloseToHigh = makeBar({ open: 100, high: 103, low: 88, close: 95, closeTimeMs: 6_000 });

    expect(buildBarOhlcPath(barCloseToLow, 'OHLC').map((p) => p.step)).toEqual(['OPEN', 'HIGH', 'LOW', 'CLOSE']);
    expect(buildBarOhlcPath(barCloseToLow, 'OLHC').map((p) => p.step)).toEqual(['OPEN', 'LOW', 'HIGH', 'CLOSE']);
    expect(buildBarOhlcPath(barCloseToLow, 'ADAPTIVE').map((p) => p.step)).toEqual(['OPEN', 'LOW', 'HIGH', 'CLOSE']);
    expect(buildBarOhlcPath(barCloseToHigh, 'ADAPTIVE').map((p) => p.step)).toEqual(['OPEN', 'HIGH', 'LOW', 'CLOSE']);
    expect(buildBarOhlcPath(barCloseToLow, 'ADAPTIVE').every((p) => p.timestampMs === 5_000)).toBe(true);

    const runWithMode = (mode: 'OHLC' | 'OLHC') => {
      const engine = new SimulatedMatchingEngine({ pathMode: mode });
      engine.enqueueCommand({ kind: 'SUBMIT', order: { orderId: 'buy-95', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: 95 } }, 0);
      engine.enqueueCommand({ kind: 'SUBMIT', order: { orderId: 'sell-105', symbol: 'BTC/USDT', side: 'SELL', type: 'LIMIT', quantity: 1, limitPrice: 105 } }, 0);
      engine.drainInflight(0);
      return engine.processBar(makeBar({ open: 100, high: 110, low: 90, close: 100, closeTimeMs: 9_000 }));
    };

    const ohlcFills = runWithMode('OHLC');
    const olhcFills = runWithMode('OLHC');
    expect(ohlcFills.map((f) => f.orderId)).toEqual(['sell-105', 'buy-95']);
    expect(olhcFills.map((f) => f.orderId)).toEqual(['buy-95', 'sell-105']);
    expect(ohlcFills.every((f) => f.timestampMs === 9_000)).toBe(true);
  });

  it('partially fills a resting limit order under maxParticipationRate and completes on subsequent bar', () => {
    const engine = new SimulatedMatchingEngine({
      pathMode: 'OHLC',
      fillModel: new SeededFillModel({ seed: 7, maxParticipationRate: 0.25 }),
    });
    engine.enqueueCommand({
      kind: 'SUBMIT',
      order: { orderId: 'ord-partial', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 5, limitPrice: 95 },
    }, 0);
    engine.drainInflight(0);

    const fillsBar1 = engine.processBar(makeBar({ open: 100, high: 101, low: 92, close: 98, volume: 12, openTimeMs: 1_000, closeTimeMs: 2_000 }));
    expect(fillsBar1).toHaveLength(1);
    expect(fillsBar1[0].quantity).toBeCloseTo(3);
    expect(fillsBar1[0].isPartial).toBe(true);
    expect(engine.getRestingOrders()).toHaveLength(1);
    expect(engine.getRestingOrders()[0].remainingQuantity).toBeCloseTo(2);

    const fillsBar2 = engine.processBar(makeBar({ open: 98, high: 100, low: 94, close: 99, volume: 12, openTimeMs: 2_000, closeTimeMs: 3_000 }));
    expect(fillsBar2).toHaveLength(1);
    expect(fillsBar2[0].quantity).toBeCloseTo(2);
    expect(fillsBar2[0].isPartial).toBe(false);
    expect(engine.getRestingOrders()).toHaveLength(0);
  });

  it('delays submit and cancel commands in inflight latency queue until releaseAtMs', () => {
    const engine = new SimulatedMatchingEngine({
      latencyModel: new FixedLatencyModel({ submitLatencyMs: 500, cancelLatencyMs: 300, modifyLatencyMs: 200 }),
    });

    const sub = engine.enqueueCommand(
      { kind: 'SUBMIT', order: { orderId: 'delayed-1', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 1, limitPrice: 90 } },
      1_000,
    );
    expect(sub.releaseAtMs).toBe(1_500);

    const earlyDrain = engine.drainInflight(1_499);
    expect(earlyDrain.acceptedOrders).toHaveLength(0);
    expect(engine.getRestingOrders()).toHaveLength(0);

    const releaseDrain = engine.drainInflight(1_500);
    expect(releaseDrain.acceptedOrders).toHaveLength(1);
    expect(engine.getRestingOrders()).toHaveLength(1);

    const cancelEntry = engine.enqueueCommand({ kind: 'CANCEL', orderId: 'delayed-1' }, 1_500);
    expect(cancelEntry.releaseAtMs).toBe(1_800);
    expect(engine.drainInflight(1_799).cancelledOrderIds).toEqual([]);
    expect(engine.drainInflight(1_800).cancelledOrderIds).toEqual(['delayed-1']);
    expect(engine.getRestingOrders()).toHaveLength(0);
  });

  it('delegates taker execution pricing to calculateOrderBookExecution when L2 levels are present', () => {
    const l2Asks = [{ price: 100.5, size: 2 }, { price: 101.5, size: 3 }];
    const l2Bids = [{ price: 99.5, size: 2 }, { price: 98.5, size: 4 }];
    const bar = makeBar({ open: 100, high: 102, low: 98, close: 100, volume: 20, l2Asks, l2Bids });
    const engine = new SimulatedMatchingEngine({ fillModel: new SeededFillModel({ seed: 9 }) });

    const step = engine.stepBar(bar, () => [
      { kind: 'SUBMIT', order: { orderId: 'l2-buy', symbol: 'BTC/USDT', side: 'BUY', type: 'MARKET', quantity: 4 } },
      { kind: 'SUBMIT', order: { orderId: 'l2-sell', symbol: 'BTC/USDT', side: 'SELL', type: 'MARKET', quantity: 3 } },
    ]);

    const expectedBuy = calculateOrderBookExecution('buy', 4, l2Asks, bar.close);
    const expectedSell = calculateOrderBookExecution('sell', 3, l2Bids, bar.close);

    expect(step.fills).toHaveLength(2);
    expect(step.fills[0].price).toBeCloseTo(expectedBuy.executedPrice);
    expect(step.fills[0].slippageBps).toBeCloseTo(expectedBuy.slippageBps);
    expect(step.fills[1].price).toBeCloseTo(expectedSell.executedPrice);
    expect(step.fills[1].slippageBps).toBeCloseTo(expectedSell.slippageBps);
  });

  it('classifies maker vs taker fees accurately and rejects invalid commands', () => {
    const engine = new SimulatedMatchingEngine({
      feeModel: new MakerTakerFeeModel({ makerFeeBps: 2, takerFeeBps: 6 }),
    });
    engine.enqueueCommand({ kind: 'SUBMIT', order: { orderId: 'maker-lim', symbol: 'BTC/USDT', side: 'BUY', type: 'LIMIT', quantity: 2, limitPrice: 95 } }, 0);
    engine.drainInflight(0);

    const step = engine.stepBar(makeBar({ open: 100, high: 102, low: 94, close: 100, closeTimeMs: 2_000 }), () => [
      { kind: 'SUBMIT', order: { orderId: 'taker-mkt', symbol: 'BTC/USDT', side: 'SELL', type: 'MARKET', quantity: 1 } },
      { kind: 'CANCEL', orderId: 'missing-order' },
      { kind: 'SUBMIT', order: { orderId: 'bad-qty', symbol: 'BTC/USDT', side: 'BUY', type: 'MARKET', quantity: 0 } },
    ]);

    const makerFill = step.fills.find((f) => f.orderId === 'maker-lim');
    const takerFill = step.fills.find((f) => f.orderId === 'taker-mkt');
    expect(makerFill?.liquiditySide).toBe('MAKER');
    expect(makerFill?.feeUsd).toBeCloseTo((2 * 95 * 2) / 10_000);
    expect(takerFill?.liquiditySide).toBe('TAKER');
    expect(takerFill?.feeUsd).toBeCloseTo((1 * 100 * 6) / 10_000);
    expect(step.rejectedCommands.map((r) => r.reason)).toEqual(['ORDER_NOT_FOUND', 'INVALID_QUANTITY']);
  });
});
