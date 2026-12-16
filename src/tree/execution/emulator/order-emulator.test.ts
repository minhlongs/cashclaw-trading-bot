import { describe, expect, it } from 'vitest';
import { OrderEmulator } from './index';

describe('OrderEmulator', () => {
  it('triggers STOP_MARKET BUY and SELL orders and releases MARKET payloads', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'stop-buy-1', symbol: 'BTC/USDT', side: 'BUY',
      orderType: 'STOP_MARKET', quantity: 0.5, triggerPrice: 50_000, createdAtMs: 1_000,
    });
    emu.registerOrder({
      emulatedOrderId: 'stop-sell-1', symbol: 'BTC/USDT', side: 'SELL',
      orderType: 'STOP_MARKET', quantity: 1.0, triggerPrice: 48_000, reduceOnly: true, createdAtMs: 1_000,
    });

    expect(emu.onPriceTick('BTC/USDT', 49_000, 1_100)).toEqual([]);

    const buyActions = emu.onPriceTick('BTC/USDT', 50_000, 1_200);
    expect(buyActions).toEqual([{
      action: 'RELEASE_TO_VENUE',
      emulatedOrderId: 'stop-buy-1',
      order: {
        emulatedOrderId: 'stop-buy-1', symbol: 'BTC/USDT', side: 'BUY', orderType: 'MARKET',
        limitPrice: undefined, quantity: 0.5, triggerPrice: 50_000, reduceOnly: false, triggeredAtMs: 1_200,
      },
    }]);
    expect(emu.getOrder('stop-buy-1')?.status).toBe('TRIGGERED');

    const sellActions = emu.onPriceTick('BTC/USDT', 47_500, 1_300);
    expect(sellActions).toHaveLength(1);
    expect(sellActions[0]).toMatchObject({
      action: 'RELEASE_TO_VENUE',
      order: { orderType: 'MARKET', reduceOnly: true },
    });
    expect(emu.getActiveOrders('BTC/USDT')).toEqual([]);
  });

  it('triggers STOP_LIMIT and releases a LIMIT payload with limitPrice', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'sl-1', symbol: 'ETH/USDT', side: 'SELL',
      orderType: 'STOP_LIMIT', quantity: 2, triggerPrice: 3_000, limitPrice: 2_980, createdAtMs: 1_000,
    });

    expect(emu.onPriceTick('ETH/USDT', 3_010, 1_100)).toEqual([]);
    const actions = emu.onPriceTick('ETH/USDT', 2_995, 1_200);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      action: 'RELEASE_TO_VENUE',
      emulatedOrderId: 'sl-1',
      order: { orderType: 'LIMIT', limitPrice: 2_980, triggerPrice: 3_000, quantity: 2 },
    });
  });

  it('ratchets TRAILING_STOP SELL watermark upward monotonically and triggers on pullback', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'ts-sell', symbol: 'BTC/USDT', side: 'SELL',
      orderType: 'TRAILING_STOP', quantity: 1, trailingOffsetBps: 500, createdAtMs: 1_000,
    });

    expect(emu.onPriceTick('BTC/USDT', 100, 1_100)).toEqual([]);
    expect(emu.getOrder('ts-sell')).toMatchObject({ watermarkPrice: 100, triggerPrice: 95 });

    expect(emu.onPriceTick('BTC/USDT', 120, 1_200)).toEqual([]);
    expect(emu.getOrder('ts-sell')).toMatchObject({ watermarkPrice: 120, triggerPrice: 114 });

    expect(emu.onPriceTick('BTC/USDT', 115, 1_300)).toEqual([]);
    expect(emu.getOrder('ts-sell')).toMatchObject({ watermarkPrice: 120, triggerPrice: 114 });

    const actions = emu.onPriceTick('BTC/USDT', 114, 1_400);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      action: 'RELEASE_TO_VENUE', emulatedOrderId: 'ts-sell',
      order: { side: 'SELL', orderType: 'MARKET', triggerPrice: 114 },
    });
  });

  it('ratchets TRAILING_STOP BUY watermark downward monotonically and triggers on bounce', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'ts-buy', symbol: 'SOL/USDT', side: 'BUY',
      orderType: 'TRAILING_STOP', quantity: 10, trailingOffsetAbs: 5, createdAtMs: 1_000,
    });

    expect(emu.onPriceTick('SOL/USDT', 100, 1_100)).toEqual([]);
    expect(emu.getOrder('ts-buy')?.triggerPrice).toBe(105);

    expect(emu.onPriceTick('SOL/USDT', 80, 1_200)).toEqual([]);
    expect(emu.getOrder('ts-buy')).toMatchObject({ watermarkPrice: 80, triggerPrice: 85 });

    expect(emu.onPriceTick('SOL/USDT', 84, 1_300)).toEqual([]);
    expect(emu.getOrder('ts-buy')?.triggerPrice).toBe(85);

    const actions = emu.onPriceTick('SOL/USDT', 85, 1_400);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      action: 'RELEASE_TO_VENUE', emulatedOrderId: 'ts-buy',
      order: { side: 'BUY', orderType: 'MARKET', triggerPrice: 85 },
    });
  });

  it('auto-cancels OCO siblings in the same linkedGroupId when one leg triggers', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'oco-sl', symbol: 'BTC/USDT', side: 'SELL', orderType: 'STOP_MARKET',
      quantity: 1, triggerPrice: 90, contingencyType: 'OCO', linkedGroupId: 'grp-1', createdAtMs: 1_000,
    });
    emu.registerOrder({
      emulatedOrderId: 'oco-tp', symbol: 'BTC/USDT', side: 'BUY', orderType: 'STOP_LIMIT',
      quantity: 1, triggerPrice: 110, limitPrice: 111, contingencyType: 'OCO', linkedGroupId: 'grp-1', createdAtMs: 1_000,
    });

    const actions = emu.onPriceTick('BTC/USDT', 89, 1_500);
    expect(actions).toEqual([
      expect.objectContaining({ action: 'RELEASE_TO_VENUE', emulatedOrderId: 'oco-sl' }),
      {
        action: 'CANCEL_SIBLING', emulatedOrderId: 'oco-tp',
        linkedGroupId: 'grp-1', triggeredByOrderId: 'oco-sl', cancelledAtMs: 1_500,
      },
    ]);
    expect(emu.getOrder('oco-tp')?.status).toBe('CANCELLED');
    expect(emu.onPriceTick('BTC/USDT', 115, 1_600)).toEqual([]);
  });

  it('keeps OTO children in WAITING_PARENT until onParentFilled activates them', () => {
    const emu = new OrderEmulator();
    const child = emu.registerOrder({
      emulatedOrderId: 'oto-child-sl', symbol: 'BTC/USDT', side: 'SELL', orderType: 'STOP_MARKET',
      quantity: 1, triggerPrice: 95, contingencyType: 'OTO', parentOrderId: 'parent-1', createdAtMs: 1_000,
    });
    expect(child.status).toBe('WAITING_PARENT');
    expect(emu.onPriceTick('BTC/USDT', 90, 1_100)).toEqual([]);

    expect(emu.onParentFilled('parent-1', 1_200)).toEqual(['oto-child-sl']);
    expect(emu.getOrder('oto-child-sl')?.status).toBe('ACTIVE');

    const actions = emu.onPriceTick('BTC/USDT', 94, 1_300);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.action).toBe('RELEASE_TO_VENUE');
  });

  it('supports manual cancelOrder and rejects invalid inputs', () => {
    const emu = new OrderEmulator();
    emu.registerOrder({
      emulatedOrderId: 'ord-1', symbol: 'BTC/USDT', side: 'BUY',
      orderType: 'STOP_MARKET', quantity: 1, triggerPrice: 100, createdAtMs: 1_000,
    });

    expect(emu.cancelOrder('ord-1', 1_100)).toBe(true);
    expect(emu.getOrder('ord-1')?.status).toBe('CANCELLED');
    expect(emu.cancelOrder('ord-1', 1_200)).toBe(false);
    expect(emu.cancelOrder('missing', 1_200)).toBe(false);
    expect(emu.getAllOrders()).toHaveLength(1);

    expect(() => emu.registerOrder({
      emulatedOrderId: 'bad-qty', symbol: 'BTC/USDT', side: 'BUY',
      orderType: 'STOP_MARKET', quantity: 0, triggerPrice: 100, createdAtMs: 1_000,
    })).toThrow();
    expect(() => emu.onPriceTick('BTC/USDT', -1, 1_000)).toThrow();
  });
});
