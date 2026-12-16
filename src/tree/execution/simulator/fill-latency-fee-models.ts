/**
 * Deterministic Fill, Latency, and Maker/Taker Fee models for SimulatedMatchingEngine.
 * Pure tree-layer implementations with seeded PRNG and L2 order-book delegation.
 */

import { calculateOrderBookExecution } from '../../exchange/simulator/slippage-model';
import { DeterministicPrng } from '../../protection/tail-stress-math';
import type {
  FeeCalculation,
  FeeModel,
  FillModel,
  FillPriceRequest,
  FillPriceResult,
  LatencyModel,
  LiquiditySide,
  SimulatedCommand,
} from './simulator-types';

export interface SeededFillModelConfig {
  readonly seed?: number;
  readonly probFillOnLimit?: number;
  readonly probSlippage?: number;
  readonly defaultSlippageBps?: number;
  readonly maxParticipationRate?: number;
}

function assertProbability(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`INVALID_${name}: expected [0, 1], got ${value}`);
  }
}

function assertNonNegativeFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`INVALID_${name}: expected >= 0, got ${value}`);
  }
}

export class SeededFillModel implements FillModel {
  private readonly prng: DeterministicPrng;
  private readonly probFillOnLimit: number;
  private readonly probSlippage: number;
  private readonly defaultSlippageBps: number;
  private readonly maxParticipationRate: number;

  public constructor(config: SeededFillModelConfig = {}) {
    const seed = config.seed ?? 42;
    const probFillOnLimit = config.probFillOnLimit ?? 1.0;
    const probSlippage = config.probSlippage ?? 0.0;
    const defaultSlippageBps = config.defaultSlippageBps ?? 0.0;
    const maxParticipationRate = config.maxParticipationRate ?? 0.0;

    if (!Number.isFinite(seed)) {
      throw new Error(`INVALID_SEED: ${seed}`);
    }
    assertProbability(probFillOnLimit, 'PROB_FILL_ON_LIMIT');
    assertProbability(probSlippage, 'PROB_SLIPPAGE');
    assertNonNegativeFinite(defaultSlippageBps, 'DEFAULT_SLIPPAGE_BPS');
    assertProbability(maxParticipationRate, 'MAX_PARTICIPATION_RATE');

    this.prng = new DeterministicPrng(seed);
    this.probFillOnLimit = probFillOnLimit;
    this.probSlippage = probSlippage;
    this.defaultSlippageBps = defaultSlippageBps;
    this.maxParticipationRate = maxParticipationRate;
  }

  public shouldFillLimitAtTouch(isStrictCross: boolean): boolean {
    if (isStrictCross) return true;
    if (this.probFillOnLimit >= 1) return true;
    if (this.probFillOnLimit <= 0) return false;
    return this.prng.nextUnit() < this.probFillOnLimit;
  }

  public computeFillQuantity(
    remainingQuantity: number,
    barVolume: number,
    usedBarVolume: number,
  ): number {
    if (!Number.isFinite(remainingQuantity) || remainingQuantity <= 0) {
      return 0;
    }
    if (this.maxParticipationRate <= 0) {
      return remainingQuantity;
    }
    const maxBarFill = barVolume * this.maxParticipationRate;
    const availableVolume = Math.max(0, maxBarFill - usedBarVolume);
    return Math.min(remainingQuantity, availableVolume);
  }

  public computeExecutionPrice(request: FillPriceRequest): FillPriceResult {
    if (request.liquiditySide === 'MAKER') {
      return {
        executedPrice: request.limitPrice ?? request.referencePrice,
        slippageBps: 0,
      };
    }

    const levels = request.side === 'BUY' ? request.bar.l2Asks : request.bar.l2Bids;
    if (levels && levels.length > 0) {
      const eligible = request.limitPrice === undefined
        ? levels
        : levels.filter((lvl) => (request.side === 'BUY' ? lvl.price <= request.limitPrice! : lvl.price >= request.limitPrice!));
      if (eligible.length > 0) {
        const l2Side = request.side === 'BUY' ? 'buy' : 'sell';
        const result = calculateOrderBookExecution(l2Side, request.quantity, eligible, request.referencePrice);
        const clamped = clampToLimit(result.executedPrice, request.side, request.limitPrice);
        return {
          executedPrice: clamped,
          slippageBps: (Math.abs(clamped - request.referencePrice) / request.referencePrice) * 10_000,
        };
      }
    }

    const applySlippage = this.defaultSlippageBps > 0 && this.probSlippage > 0
      && (this.probSlippage >= 1 || this.prng.nextUnit() < this.probSlippage);
    const factor = !applySlippage ? 1
      : request.side === 'BUY' ? 1 + this.defaultSlippageBps / 10_000 : 1 - this.defaultSlippageBps / 10_000;
    const executedPrice = clampToLimit(request.referencePrice * factor, request.side, request.limitPrice);
    return {
      executedPrice,
      slippageBps: (Math.abs(executedPrice - request.referencePrice) / request.referencePrice) * 10_000,
    };
  }
}

function clampToLimit(price: number, side: 'BUY' | 'SELL', limitPrice?: number): number {
  if (limitPrice === undefined) return price;
  return side === 'BUY' ? Math.min(price, limitPrice) : Math.max(price, limitPrice);
}

export interface FixedLatencyModelConfig {
  readonly submitLatencyMs?: number;
  readonly cancelLatencyMs?: number;
  readonly modifyLatencyMs?: number;
}

export class FixedLatencyModel implements LatencyModel {
  private readonly submitLatencyMs: number;
  private readonly cancelLatencyMs: number;
  private readonly modifyLatencyMs: number;

  public constructor(config: FixedLatencyModelConfig = {}) {
    const submitLatencyMs = config.submitLatencyMs ?? 0;
    const cancelLatencyMs = config.cancelLatencyMs ?? 0;
    const modifyLatencyMs = config.modifyLatencyMs ?? 0;

    assertNonNegativeFinite(submitLatencyMs, 'SUBMIT_LATENCY_MS');
    assertNonNegativeFinite(cancelLatencyMs, 'CANCEL_LATENCY_MS');
    assertNonNegativeFinite(modifyLatencyMs, 'MODIFY_LATENCY_MS');

    this.submitLatencyMs = Math.trunc(submitLatencyMs);
    this.cancelLatencyMs = Math.trunc(cancelLatencyMs);
    this.modifyLatencyMs = Math.trunc(modifyLatencyMs);
  }

  public getLatencyMs(kind: SimulatedCommand['kind']): number {
    if (kind === 'SUBMIT') return this.submitLatencyMs;
    if (kind === 'CANCEL') return this.cancelLatencyMs;
    return this.modifyLatencyMs;
  }
}

export interface MakerTakerFeeModelConfig {
  readonly makerFeeBps?: number;
  readonly takerFeeBps?: number;
}

export class MakerTakerFeeModel implements FeeModel {
  private readonly makerFeeBps: number;
  private readonly takerFeeBps: number;

  public constructor(config: MakerTakerFeeModelConfig = {}) {
    const makerFeeBps = config.makerFeeBps ?? 2;
    const takerFeeBps = config.takerFeeBps ?? 5;
    if (!Number.isFinite(makerFeeBps)) {
      throw new Error(`INVALID_MAKER_FEE_BPS: ${makerFeeBps}`);
    }
    if (!Number.isFinite(takerFeeBps)) {
      throw new Error(`INVALID_TAKER_FEE_BPS: ${takerFeeBps}`);
    }
    this.makerFeeBps = makerFeeBps;
    this.takerFeeBps = takerFeeBps;
  }

  public calculateFee(notionalUsd: number, liquiditySide: LiquiditySide): FeeCalculation {
    assertNonNegativeFinite(notionalUsd, 'NOTIONAL_USD');
    const feeBps = liquiditySide === 'MAKER' ? this.makerFeeBps : this.takerFeeBps;
    return {
      feeUsd: (notionalUsd * feeBps) / 10_000,
      feeBps,
      liquiditySide,
    };
  }
}
