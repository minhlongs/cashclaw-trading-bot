/**
 * Strategy-to-Engine parity bridge for SimulatedBacktestEngine.
 * Wires CapitalProtectionEngine -> OrderEmulator -> PaperOrderLifecycleEngine
 * -> SimulatedMatchingEngine -> MicroDoubleEntryLedger -> InMemoryRunEventLog.
 */

import type { BotTrade } from '@/tree/bot/types';
import type { GridStrategyCallbacks } from '@/tree/bot/strategies/grid';
import type { MeanRevStrategyCallbacks } from '@/tree/bot/strategies/mean-reversion';
import type { VolatilityDcaCallbacks } from '@/tree/bot/strategies/volatility-dca';
import type { OrderRequest, OrderResult } from '@/tree/exchange/types';
import type { SimulatedClock } from '@/tree/execution/clock';
import { OrderEmulator } from '@/tree/execution/emulator';
import { PaperOrderLifecycleEngine } from '@/tree/execution/lifecycle/paper-order-lifecycle-engine';
import type { SimulatedBar, SimulatedCommand, SimulatedFill, SimulatedMatchingEngine } from '@/tree/execution/simulator';
import { BASE_UNITS_PER_ASSET, MICRO_USD_PER_USD, MicroDoubleEntryLedger, ZERO_BIGINT } from '@/tree/ledger';
import { CapitalProtectionEngine, type MarketMicrostructureSnapshot, type ProtectionTickContext } from '@/tree/protection';
import type { InMemoryRunEventLog } from '../flight-recorder';
import type { Fill } from './paper-exchange';

function toBaseUnits(qty: number): bigint {
  return BigInt(Math.max(1, Math.round(qty * Number(BASE_UNITS_PER_ASSET))));
}

function toMicroUsd(usd: number): bigint {
  return BigInt(Math.max(0, Math.round(usd * Number(MICRO_USD_PER_USD))));
}

function fromMicroUsd(micro: bigint): number {
  return Number(micro) / Number(MICRO_USD_PER_USD);
}

export interface SimulatedBridgeDeps {
  readonly botId: string;
  readonly strategyId: string;
  readonly symbol: string;
  readonly clock: SimulatedClock;
  readonly protection: CapitalProtectionEngine;
  readonly emulator: OrderEmulator;
  readonly lifecycle: PaperOrderLifecycleEngine;
  readonly ledger: MicroDoubleEntryLedger;
  readonly matching: SimulatedMatchingEngine;
  readonly eventLog: InMemoryRunEventLog;
}

export class SimulatedStrategyBridge implements GridStrategyCallbacks, MeanRevStrategyCallbacks, VolatilityDcaCallbacks {
  public readonly fills: Fill[] = [];
  public riskBlockedCount = 0;
  private readonly deps: SimulatedBridgeDeps;
  private readonly pendingCommands: SimulatedCommand[] = [];
  private candleIndex = 0;
  private currentBar: SimulatedBar | null = null;
  private peakEquityUsd = 0;
  private orderSeq = 0;

  public constructor(deps: SimulatedBridgeDeps) {
    this.deps = deps;
    this.peakEquityUsd = fromMicroUsd(deps.ledger.getBalanceSheet().equityMicroUsd);
  }

  public setBarContext(bar: SimulatedBar, candleIndex: number): void {
    this.currentBar = bar;
    this.candleIndex = candleIndex;
    const eq = fromMicroUsd(this.deps.ledger.getBalanceSheet().equityMicroUsd);
    if (eq > this.peakEquityUsd) this.peakEquityUsd = eq;
  }

  public drainPendingCommands(): readonly SimulatedCommand[] {
    if (this.pendingCommands.length === 0) return [];
    const copy = [...this.pendingCommands];
    this.pendingCommands.length = 0;
    return copy;
  }

  public processEmulatorTick(price: number, nowMs: number): void {
    for (const act of this.deps.emulator.onPriceTick(this.deps.symbol, price, nowMs)) {
      if (act.action !== 'RELEASE_TO_VENUE') continue;
      const ord = act.order;
      this.deps.eventLog.append({
        eventType: 'EMULATOR_TRIGGERED', tsMs: nowMs, causationId: act.emulatedOrderId,
        payload: { emulatedOrderId: act.emulatedOrderId, side: ord.side, orderType: ord.orderType, quantity: ord.quantity },
      });
      this.submitProtectedOrder(
        ord.side === 'BUY' ? 'buy' : 'sell', ord.orderType === 'LIMIT' ? 'limit' : 'market',
        ord.quantity, ord.limitPrice ?? price, ord.reduceOnly,
      );
    }
  }

  public applySimulatedFills(simFills: readonly SimulatedFill[]): void {
    for (const sf of simFills) {
      const qtyBase = toBaseUnits(sf.quantity);
      const priceMicro = toMicroUsd(sf.price);
      const feeMicro = toMicroUsd(sf.feeUsd);
      const res = this.deps.lifecycle.applyFillEvent({
        fillEventId: sf.fillId, clientOrderId: sf.orderId, seq: this.deps.eventLog.getEvents().length + 1,
        fillQtyBase: qtyBase, fillPriceMicroUsd: priceMicro, feeMicroUsd: feeMicro, timestampMs: sf.timestampMs,
      });
      if (!res.ok) continue;
      this.deps.eventLog.append({
        eventType: 'ORDER_FILLED', tsMs: sf.timestampMs, causationId: sf.orderId,
        payload: {
          fillEventId: sf.fillId, clientOrderId: sf.orderId,
          fillQtyBase: qtyBase.toString(), fillPriceMicroUsd: priceMicro.toString(), feeMicroUsd: feeMicro.toString(),
        },
      });
      this.fills.push({
        candleIndex: this.candleIndex, timestamp: sf.timestampMs, side: sf.side === 'BUY' ? 'buy' : 'sell',
        price: sf.price, quantity: sf.quantity, fee: sf.feeUsd,
      });
      if (!sf.isPartial) this.deps.emulator.onParentFilled(sf.orderId, sf.timestampMs);
    }
  }

  public async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const refPrice = req.price ?? this.currentBar?.close ?? 0;
    return this.submitProtectedOrder(req.side, req.type === 'limit' ? 'limit' : 'market', req.quantity, refPrice, false);
  }

  public async placeMarketOrder(side: 'buy' | 'sell', quantity: number, price: number): Promise<OrderResult> {
    return this.submitProtectedOrder(side, 'market', quantity, price, false);
  }

  public onTrade(_trade: BotTrade): void {}
  public onLog(_msg: string): void {}
  public hasOpenPosition(): boolean {
    return this.deps.ledger.getPosition(this.deps.symbol).signedQtyBase !== ZERO_BIGINT;
  }

  private submitProtectedOrder(
    side: 'buy' | 'sell', type: 'market' | 'limit', quantity: number, price: number, reduceOnly: boolean,
  ): OrderResult {
    const nowMs = this.deps.clock.nowMs();
    const orderId = `${this.deps.botId}_ord_${++this.orderSeq}`;
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0) {
      return this.rejectedResult(orderId, side, type, nowMs);
    }
    const ctx = this.buildProtectionContext(nowMs, price);
    const decision = this.deps.protection.evaluatePreTrade({
      orderId, botId: this.deps.botId, strategyId: this.deps.strategyId, symbol: this.deps.symbol,
      side: side === 'buy' ? 'BUY' : 'SELL', orderType: type === 'limit' ? 'LIMIT' : 'MARKET',
      price, quantity, reduceOnly, timestampMs: nowMs,
    }, ctx);
    if (!decision.allowed) {
      this.riskBlockedCount += 1;
      this.deps.eventLog.append({
        eventType: 'RISK_BLOCKED', tsMs: nowMs, causationId: orderId,
        payload: { orderId, controlId: decision.controlId, action: decision.action, reason: decision.reason },
      });
      return this.rejectedResult(orderId, side, type, nowMs);
    }
    const qtyBase = toBaseUnits(quantity);
    const priceMicro = toMicroUsd(price);
    const sub = this.deps.lifecycle.submitOrder({
      idempotencyKey: orderId, symbol: this.deps.symbol, side, type,
      quantityBase: qtyBase, priceMicroUsd: priceMicro, reduceOnly, nowMs,
    });
    if (!sub.ok) return this.rejectedResult(orderId, side, type, nowMs);
    this.deps.eventLog.append({
      eventType: 'ORDER_SUBMITTED', tsMs: nowMs, causationId: orderId,
      payload: {
        clientOrderId: orderId, symbol: this.deps.symbol, side, type,
        quantityBase: qtyBase.toString(), priceMicroUsd: priceMicro.toString(), reduceOnly,
      },
    });
    this.pendingCommands.push({
      kind: 'SUBMIT',
      order: {
        orderId, symbol: this.deps.symbol, side: side === 'buy' ? 'BUY' : 'SELL',
        type: type === 'limit' ? 'LIMIT' : 'MARKET', quantity,
        ...(type === 'limit' ? { limitPrice: price } : {}),
      },
    });
    return {
      id: orderId, exchangeId: 'simulated', symbol: this.deps.symbol, side, type,
      price, quantity, filled: 0, status: 'open', fee: 0, feeCurrency: 'USDT', timestamp: nowMs, pnl: 0,
    };
  }

  private buildProtectionContext(nowMs: number, price: number): ProtectionTickContext {
    const eq = Math.max(1, fromMicroUsd(this.deps.ledger.getBalanceSheet().equityMicroUsd));
    const market: MarketMicrostructureSnapshot = {
      symbol: this.deps.symbol, timestampMs: nowMs, midPrice: price,
      bestBid: price * 0.9999, bestAsk: price * 1.0001, spreadBps: 2,
      bookDepthUsd: 1_000_000, barVolumeUsd: Math.max(100_000, (this.currentBar?.volume ?? 100) * price),
      barReturnSigma: 0.5, jumpShockBps: 5,
    };
    return {
      nowMs, equityUsd: eq, peakEquityUsd: Math.max(this.peakEquityUsd, eq),
      rolling24hPnlUsd: 0, rolling24hRefEquityUsd: eq, positions: [], markets: { [this.deps.symbol]: market },
    };
  }

  private rejectedResult(id: string, side: 'buy' | 'sell', type: 'market' | 'limit', timestamp: number): OrderResult {
    return {
      id, exchangeId: 'simulated', symbol: this.deps.symbol, side, type,
      price: 0, quantity: 0, filled: 0, status: 'rejected', fee: 0, feeCurrency: 'USDT', timestamp, pnl: 0,
    };
  }
}
