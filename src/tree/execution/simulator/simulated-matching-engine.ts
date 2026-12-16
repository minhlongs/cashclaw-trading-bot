/**
 * Clean-room 3-phase deterministic SimulatedMatchingEngine (ADR-001 paper/backtest only).
 * Phase 1: processBar -> Phase 2: enqueueCommand -> Phase 3: drainInflight.
 */

import { buildBarOhlcPath, validateSimulatedBar } from './bar-ohlc-path';
import { FixedLatencyModel, MakerTakerFeeModel, SeededFillModel } from './fill-latency-fee-models';
import type {
  BarPathMode, BarProcessedContext, FeeModel, FillModel, InflightCommand, LatencyModel,
  LiquiditySide, MatchingStepResult, ModifyOrderCommand, RejectedCommand, RestingOrder,
  SimulatedBar, SimulatedCommand, SimulatedFill, SimulatedMatchingEngineConfig, SubmitOrderCommand,
} from './simulator-types';

const QTY_EPSILON = 1e-12;
type MutableOrder = { -readonly [K in keyof RestingOrder]: RestingOrder[K] };
interface DrainAcc { fills: SimulatedFill[]; accepted: RestingOrder[]; cancelled: string[]; rejected: RejectedCommand[] }

export class SimulatedMatchingEngine {
  private readonly pathMode: BarPathMode;
  private readonly fillModel: FillModel;
  private readonly latencyModel: LatencyModel;
  private readonly feeModel: FeeModel;
  private readonly restingOrders = new Map<string, MutableOrder>();
  private readonly inflightQueue: InflightCommand[] = [];
  private readonly lastBarBySymbol = new Map<string, SimulatedBar>();
  private readonly usedBarVolumeBySymbol = new Map<string, number>();
  private currentMs = 0;
  private nextCommandSeq = 1;
  private nextOrderSeq = 1;
  private nextFillSeq = 1;

  public constructor(config: SimulatedMatchingEngineConfig = {}) {
    this.pathMode = config.pathMode ?? 'ADAPTIVE';
    this.fillModel = config.fillModel ?? new SeededFillModel();
    this.latencyModel = config.latencyModel ?? new FixedLatencyModel();
    this.feeModel = config.feeModel ?? new MakerTakerFeeModel();
  }

  public nowMs(): number { return this.currentMs; }

  public getRestingOrders(): readonly RestingOrder[] {
    return Array.from(this.restingOrders.values()).sort((a, b) => a.sequence - b.sequence).map((o) => ({ ...o }));
  }

  public getInflightCommands(): readonly InflightCommand[] {
    return [...this.inflightQueue].sort((a, b) => a.releaseAtMs - b.releaseAtMs || a.seq - b.seq);
  }

  public processBar(bar: SimulatedBar): readonly SimulatedFill[] {
    validateSimulatedBar(bar);
    const barCloseMs = Math.trunc(bar.closeTimeMs);
    if (barCloseMs < this.currentMs) throw new Error(`NON_MONOTONIC_BAR_TIME: bar=${barCloseMs} < now=${this.currentMs}`);
    this.currentMs = barCloseMs;
    this.usedBarVolumeBySymbol.set(bar.symbol, 0);
    this.lastBarBySymbol.set(bar.symbol, bar);

    const path = buildBarOhlcPath(bar, this.pathMode);
    const fills: SimulatedFill[] = [];
    const orders = Array.from(this.restingOrders.values())
      .filter((o) => o.symbol === bar.symbol).sort((a, b) => a.sequence - b.sequence);

    for (const point of path) {
      for (const order of orders) {
        if (order.remainingQuantity <= QTY_EPSILON) continue;
        if (order.type === 'MARKET') {
          const fill = this.executeFill(order, bar, point.price, 'TAKER');
          if (fill) fills.push(fill);
          continue;
        }
        const limit = order.limitPrice;
        if (limit === undefined) continue;
        const triggered = order.side === 'BUY' ? point.price <= limit : point.price >= limit;
        const strict = order.side === 'BUY' ? point.price < limit : point.price > limit;
        if (!triggered || !this.fillModel.shouldFillLimitAtTouch(strict)) continue;
        const fill = this.executeFill(order, bar, limit, 'MAKER');
        if (fill) fills.push(fill);
      }
    }
    return fills;
  }

  public enqueueCommand(command: SimulatedCommand, submittedAtMs = this.currentMs): InflightCommand {
    if (!Number.isFinite(submittedAtMs) || submittedAtMs < 0) throw new Error(`INVALID_SUBMITTED_AT_MS: ${submittedAtMs}`);
    const ts = Math.trunc(submittedAtMs);
    if (ts < this.currentMs) throw new Error(`NON_MONOTONIC_COMMAND_TIME: submitted=${ts} < now=${this.currentMs}`);
    const entry: InflightCommand = { seq: this.nextCommandSeq++, submittedAtMs: ts, releaseAtMs: ts + this.latencyModel.getLatencyMs(command.kind), command };
    this.inflightQueue.push(entry);
    return entry;
  }

  public drainInflight(nowMs = this.currentMs): MatchingStepResult {
    if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error(`INVALID_DRAIN_NOW_MS: ${nowMs}`);
    const ts = Math.trunc(nowMs);
    if (ts < this.currentMs) throw new Error(`NON_MONOTONIC_DRAIN_TIME: drain=${ts} < now=${this.currentMs}`);
    this.currentMs = ts;
    const acc: DrainAcc = { fills: [], accepted: [], cancelled: [], rejected: [] };
    for (let idx = this.findNextDueIndex(ts); idx >= 0; idx = this.findNextDueIndex(ts)) {
      const [entry] = this.inflightQueue.splice(idx, 1);
      const cmd = entry.command;
      if (cmd.kind === 'SUBMIT') this.applySubmit(cmd, ts, acc);
      else if (cmd.kind === 'CANCEL') {
        if (this.restingOrders.delete(cmd.orderId)) acc.cancelled.push(cmd.orderId);
        else acc.rejected.push({ command: cmd, reason: 'ORDER_NOT_FOUND', timestampMs: ts });
      } else this.applyModify(cmd, ts, acc);
    }
    return { fills: acc.fills, acceptedOrders: acc.accepted, cancelledOrderIds: acc.cancelled, rejectedCommands: acc.rejected, restingOrderCount: this.restingOrders.size };
  }

  public stepBar(bar: SimulatedBar, onBarProcessed?: (ctx: BarProcessedContext) => readonly SimulatedCommand[]): MatchingStepResult {
    const phase1Fills = this.processBar(bar);
    const barCloseMs = Math.trunc(bar.closeTimeMs);
    if (onBarProcessed) {
      for (const cmd of onBarProcessed({ bar, nowMs: barCloseMs, phase1Fills, restingOrders: this.getRestingOrders() })) this.enqueueCommand(cmd, barCloseMs);
    }
    const phase3 = this.drainInflight(barCloseMs);
    return { ...phase3, fills: [...phase1Fills, ...phase3.fills], restingOrderCount: this.restingOrders.size };
  }

  private findNextDueIndex(upToMs: number): number {
    let best = -1;
    for (let i = 0; i < this.inflightQueue.length; i += 1) {
      const c = this.inflightQueue[i];
      if (c.releaseAtMs > upToMs) continue;
      if (best < 0 || c.releaseAtMs < this.inflightQueue[best].releaseAtMs
        || (c.releaseAtMs === this.inflightQueue[best].releaseAtMs && c.seq < this.inflightQueue[best].seq)) best = i;
    }
    return best;
  }

  private applySubmit(cmd: SubmitOrderCommand, ts: number, acc: DrainAcc): void {
    const { order } = cmd;
    const reason = !order.orderId.trim() || !order.symbol.trim() ? 'INVALID_ORDER_FIELDS'
      : this.restingOrders.has(order.orderId) ? 'DUPLICATE_ORDER_ID'
      : !Number.isFinite(order.quantity) || order.quantity <= 0 ? 'INVALID_QUANTITY'
      : order.type === 'LIMIT' && (order.limitPrice === undefined || !Number.isFinite(order.limitPrice) || order.limitPrice <= 0) ? 'INVALID_LIMIT_PRICE'
      : null;
    if (reason) { acc.rejected.push({ command: cmd, reason, timestampMs: ts }); return; }
    const resting: MutableOrder = {
      ...order, remainingQuantity: order.quantity, filledQuantity: 0, acceptedAtMs: ts, sequence: this.nextOrderSeq++,
    };
    this.restingOrders.set(resting.orderId, resting);
    this.tryImmediateFill(resting, acc.fills);
    acc.accepted.push({ ...resting });
  }

  private applyModify(cmd: ModifyOrderCommand, ts: number, acc: DrainAcc): void {
    const existing = this.restingOrders.get(cmd.orderId);
    const reason = !existing ? 'ORDER_NOT_FOUND'
      : cmd.newQuantity !== undefined && (!Number.isFinite(cmd.newQuantity) || cmd.newQuantity <= existing.filledQuantity) ? 'INVALID_MODIFY_QUANTITY'
      : cmd.newLimitPrice !== undefined && (existing.type !== 'LIMIT' || !Number.isFinite(cmd.newLimitPrice) || cmd.newLimitPrice <= 0) ? 'INVALID_MODIFY_LIMIT_PRICE'
      : null;
    if (reason || !existing) { acc.rejected.push({ command: cmd, reason: reason ?? 'ORDER_NOT_FOUND', timestampMs: ts }); return; }
    if (cmd.newQuantity !== undefined) { existing.quantity = cmd.newQuantity; existing.remainingQuantity = cmd.newQuantity - existing.filledQuantity; }
    if (cmd.newLimitPrice !== undefined) existing.limitPrice = cmd.newLimitPrice;
    this.tryImmediateFill(existing, acc.fills);
  }

  private tryImmediateFill(order: MutableOrder, fills: SimulatedFill[]): void {
    const bar = this.lastBarBySymbol.get(order.symbol);
    if (!bar) return;
    const levels = order.side === 'BUY' ? bar.l2Asks : bar.l2Bids;
    const limitCap = order.type === 'LIMIT' ? order.limitPrice : undefined;
    let qtyCap = order.remainingQuantity;
    if (limitCap !== undefined && levels && levels.length > 0) {
      const eligible = levels.filter((l) => (order.side === 'BUY' ? l.price <= limitCap : l.price >= limitCap));
      qtyCap = Math.min(qtyCap, eligible.reduce((s, l) => s + l.size, 0));
      if (qtyCap <= QTY_EPSILON) return;
    }
    const marketable = order.type === 'MARKET'
      || (limitCap !== undefined && (order.side === 'BUY' ? limitCap >= bar.close : limitCap <= bar.close));
    if (!marketable) return;
    const fill = this.executeFill(order, bar, bar.close, 'TAKER', qtyCap);
    if (fill) fills.push(fill);
  }

  private executeFill(
    order: MutableOrder, bar: SimulatedBar, refPrice: number, liq: LiquiditySide, maxQty = order.remainingQuantity,
  ): SimulatedFill | null {
    const used = this.usedBarVolumeBySymbol.get(bar.symbol) ?? 0;
    const qty = this.fillModel.computeFillQuantity(Math.min(order.remainingQuantity, maxQty), bar.volume, used);
    if (qty <= QTY_EPSILON) return null;
    const { executedPrice, slippageBps } = this.fillModel.computeExecutionPrice({
      side: order.side, quantity: qty, referencePrice: refPrice, liquiditySide: liq, bar, limitPrice: order.limitPrice,
    });
    const notionalUsd = qty * executedPrice;
    const fee = this.feeModel.calculateFee(notionalUsd, liq);
    order.filledQuantity += qty;
    order.remainingQuantity = Math.max(0, order.remainingQuantity - qty);
    this.usedBarVolumeBySymbol.set(bar.symbol, used + qty);
    const isPartial = order.remainingQuantity > QTY_EPSILON;
    if (!isPartial) { order.remainingQuantity = 0; this.restingOrders.delete(order.orderId); }
    return {
      fillId: `sim_fill_${this.nextFillSeq++}`, orderId: order.orderId, symbol: order.symbol, side: order.side,
      quantity: qty, price: executedPrice, notionalUsd, feeUsd: fee.feeUsd, liquiditySide: fee.liquiditySide,
      slippageBps, timestampMs: this.currentMs, isPartial,
    };
  }
}
