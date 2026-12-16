/**
 * Deterministic venue-agnostic OrderEmulator for STOP_MARKET, STOP_LIMIT,
 * TRAILING_STOP, OCO, and OTO orders (ADR-001 paper/backtest safe).
 */

import type {
  EmulatedContingencyType,
  EmulatedOrder,
  EmulatedTriggerAction,
  RegisterEmulatedOrderInput,
} from './emulator-types';

type MutableEmulatedOrder = { -readonly [K in keyof EmulatedOrder]: EmulatedOrder[K] };

function isPos(v: number | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isValidTs(v: number): boolean {
  return Number.isFinite(v) && v >= 0;
}

function validateTrailingInput(input: RegisterEmulatedOrderInput): void {
  const hasBps = input.trailingOffsetBps !== undefined;
  const hasAbs = input.trailingOffsetAbs !== undefined;
  if (hasBps === hasAbs) throw new Error('TRAILING_STOP requires exactly one of trailingOffsetBps or trailingOffsetAbs');
  if (hasBps && (!isPos(input.trailingOffsetBps) || input.trailingOffsetBps >= 10_000)) {
    throw new Error('trailingOffsetBps must be finite and in (0, 10000)');
  }
  if (hasAbs && !isPos(input.trailingOffsetAbs)) throw new Error('trailingOffsetAbs must be a positive finite number');
  if (input.triggerPrice !== undefined && !isPos(input.triggerPrice)) {
    throw new Error('triggerPrice must be a positive finite number when provided');
  }
}

function validateOrderTypeParams(input: RegisterEmulatedOrderInput): void {
  if (input.orderType === 'STOP_MARKET' && !isPos(input.triggerPrice)) {
    throw new Error('STOP_MARKET requires a positive finite triggerPrice');
  }
  if (input.orderType === 'STOP_LIMIT' && (!isPos(input.triggerPrice) || !isPos(input.limitPrice))) {
    throw new Error('STOP_LIMIT requires positive finite triggerPrice and limitPrice');
  }
  if (input.orderType === 'TRAILING_STOP') validateTrailingInput(input);
}

function validateOrderInput(input: RegisterEmulatedOrderInput, exists: boolean): void {
  if (!input.emulatedOrderId.trim()) throw new Error('emulatedOrderId must be non-empty');
  if (exists) throw new Error(`Duplicate emulatedOrderId: ${input.emulatedOrderId}`);
  if (!input.symbol.trim()) throw new Error('symbol must be non-empty');
  if (!isPos(input.quantity)) throw new Error('quantity must be a positive finite number');
  if (!isValidTs(input.createdAtMs)) throw new Error('createdAtMs must be a non-negative finite number');
  validateOrderTypeParams(input);
  const contingency: EmulatedContingencyType = input.contingencyType ?? 'NONE';
  if (contingency === 'OCO' && !input.linkedGroupId?.trim()) throw new Error('OCO requires linkedGroupId');
  if (contingency === 'OTO' && !input.parentOrderId?.trim()) throw new Error('OTO requires parentOrderId');
}

export class OrderEmulator {
  private readonly orders = new Map<string, MutableEmulatedOrder>();

  registerOrder(input: RegisterEmulatedOrderInput): EmulatedOrder {
    validateOrderInput(input, this.orders.has(input.emulatedOrderId));
    const contingencyType: EmulatedContingencyType = input.contingencyType ?? 'NONE';
    const order: MutableEmulatedOrder = {
      emulatedOrderId: input.emulatedOrderId,
      symbol: input.symbol,
      side: input.side,
      orderType: input.orderType,
      quantity: input.quantity,
      triggerPrice: input.triggerPrice,
      limitPrice: input.limitPrice,
      trailingOffsetBps: input.trailingOffsetBps,
      trailingOffsetAbs: input.trailingOffsetAbs,
      watermarkPrice: undefined,
      contingencyType,
      linkedGroupId: input.linkedGroupId,
      parentOrderId: input.parentOrderId,
      reduceOnly: input.reduceOnly ?? false,
      status: contingencyType === 'OTO' ? 'WAITING_PARENT' : 'ACTIVE',
      createdAtMs: input.createdAtMs,
      updatedAtMs: input.createdAtMs,
    };
    this.orders.set(order.emulatedOrderId, order);
    return { ...order };
  }

  onPriceTick(symbol: string, price: number, nowMs: number): EmulatedTriggerAction[] {
    if (!symbol.trim()) throw new Error('symbol must be non-empty');
    if (!isPos(price)) throw new Error('price must be a positive finite number');
    if (!isValidTs(nowMs)) throw new Error('nowMs must be a non-negative finite number');

    const actions: EmulatedTriggerAction[] = [];
    for (const order of this.orders.values()) {
      if (order.symbol !== symbol || order.status !== 'ACTIVE') continue;
      if (order.orderType === 'TRAILING_STOP') this.updateTrailingWatermark(order, price, nowMs);
      if (order.triggerPrice === undefined) continue;
      const triggered = order.side === 'BUY' ? price >= order.triggerPrice : price <= order.triggerPrice;
      if (!triggered) continue;

      order.status = 'TRIGGERED';
      order.updatedAtMs = nowMs;
      actions.push({
        action: 'RELEASE_TO_VENUE',
        emulatedOrderId: order.emulatedOrderId,
        order: {
          emulatedOrderId: order.emulatedOrderId,
          symbol: order.symbol,
          side: order.side,
          orderType: order.orderType === 'STOP_LIMIT' ? 'LIMIT' : 'MARKET',
          limitPrice: order.orderType === 'STOP_LIMIT' ? order.limitPrice : undefined,
          quantity: order.quantity,
          triggerPrice: order.triggerPrice,
          reduceOnly: order.reduceOnly,
          triggeredAtMs: nowMs,
        },
      });
      if (order.contingencyType === 'OCO' && order.linkedGroupId) {
        this.cancelOcoSiblings(order.emulatedOrderId, order.linkedGroupId, nowMs, actions);
      }
    }
    return actions;
  }

  onParentFilled(parentOrderId: string, nowMs: number): readonly string[] {
    if (!parentOrderId.trim()) throw new Error('parentOrderId must be non-empty');
    if (!isValidTs(nowMs)) throw new Error('nowMs must be a non-negative finite number');
    const activated: string[] = [];
    for (const order of this.orders.values()) {
      if (order.contingencyType === 'OTO' && order.parentOrderId === parentOrderId && order.status === 'WAITING_PARENT') {
        order.status = 'ACTIVE';
        order.updatedAtMs = nowMs;
        activated.push(order.emulatedOrderId);
      }
    }
    return activated;
  }

  cancelOrder(emulatedOrderId: string, nowMs: number): boolean {
    if (!isValidTs(nowMs)) throw new Error('nowMs must be a non-negative finite number');
    const order = this.orders.get(emulatedOrderId);
    if (!order || order.status === 'TRIGGERED' || order.status === 'CANCELLED') return false;
    order.status = 'CANCELLED';
    order.updatedAtMs = nowMs;
    return true;
  }

  getOrder(emulatedOrderId: string): EmulatedOrder | undefined {
    const order = this.orders.get(emulatedOrderId);
    return order ? { ...order } : undefined;
  }

  getActiveOrders(symbol?: string): readonly EmulatedOrder[] {
    const result: EmulatedOrder[] = [];
    for (const order of this.orders.values()) {
      if (order.status === 'ACTIVE' && (symbol === undefined || order.symbol === symbol)) result.push({ ...order });
    }
    return result;
  }

  getAllOrders(): readonly EmulatedOrder[] {
    return Array.from(this.orders.values(), (order) => ({ ...order }));
  }

  private updateTrailingWatermark(order: MutableEmulatedOrder, price: number, nowMs: number): void {
    const isBuy = order.side === 'BUY';
    const improves = order.watermarkPrice === undefined || (isBuy ? price < order.watermarkPrice : price > order.watermarkPrice);
    if (!improves) return;
    order.watermarkPrice = price;
    const candidate = isBuy
      ? order.trailingOffsetAbs !== undefined ? price + order.trailingOffsetAbs : price * (1 + (order.trailingOffsetBps ?? 0) / 10_000)
      : order.trailingOffsetAbs !== undefined ? Math.max(0, price - order.trailingOffsetAbs) : price * (1 - (order.trailingOffsetBps ?? 0) / 10_000);
    if (order.triggerPrice === undefined || (isBuy ? candidate < order.triggerPrice : candidate > order.triggerPrice)) {
      order.triggerPrice = candidate;
    }
    order.updatedAtMs = nowMs;
  }

  private cancelOcoSiblings(
    triggeredOrderId: string,
    linkedGroupId: string,
    nowMs: number,
    actions: EmulatedTriggerAction[],
  ): void {
    for (const s of this.orders.values()) {
      if (s.emulatedOrderId === triggeredOrderId || s.contingencyType !== 'OCO' || s.linkedGroupId !== linkedGroupId) continue;
      if (s.status === 'TRIGGERED' || s.status === 'CANCELLED') continue;
      s.status = 'CANCELLED';
      s.updatedAtMs = nowMs;
      actions.push({
        action: 'CANCEL_SIBLING',
        emulatedOrderId: s.emulatedOrderId,
        linkedGroupId,
        triggeredByOrderId: triggeredOrderId,
        cancelledAtMs: nowMs,
      });
    }
  }
}
