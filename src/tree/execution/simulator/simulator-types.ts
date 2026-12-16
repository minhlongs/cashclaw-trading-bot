/**
 * Pure deterministic SimulatedMatchingEngine contracts (ADR-001 paper/backtest only).
 */

import type { L2OrderBookLevel } from '../../exchange/simulator/l2-types';

export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT';
export type LiquiditySide = 'MAKER' | 'TAKER';
export type BarPathMode = 'OHLC' | 'OLHC' | 'ADAPTIVE';
export type BarPathStep = 'OPEN' | 'HIGH' | 'LOW' | 'CLOSE';

export interface BarPathPoint {
  readonly step: BarPathStep;
  readonly price: number;
  readonly timestampMs: number;
}

export interface SimulatedBar {
  readonly symbol: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly l2Bids?: readonly L2OrderBookLevel[];
  readonly l2Asks?: readonly L2OrderBookLevel[];
}

export interface SimulatedOrder {
  readonly orderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly quantity: number;
  readonly limitPrice?: number;
}

export interface RestingOrder {
  readonly orderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly type: OrderType;
  readonly quantity: number;
  readonly remainingQuantity: number;
  readonly filledQuantity: number;
  readonly limitPrice?: number;
  readonly acceptedAtMs: number;
  readonly sequence: number;
}

export interface SubmitOrderCommand {
  readonly kind: 'SUBMIT';
  readonly order: SimulatedOrder;
}

export interface CancelOrderCommand {
  readonly kind: 'CANCEL';
  readonly orderId: string;
}

export interface ModifyOrderCommand {
  readonly kind: 'MODIFY';
  readonly orderId: string;
  readonly newQuantity?: number;
  readonly newLimitPrice?: number;
}

export type SimulatedCommand =
  | SubmitOrderCommand
  | CancelOrderCommand
  | ModifyOrderCommand;

export interface InflightCommand {
  readonly seq: number;
  readonly submittedAtMs: number;
  readonly releaseAtMs: number;
  readonly command: SimulatedCommand;
}

export interface SimulatedFill {
  readonly fillId: string;
  readonly orderId: string;
  readonly symbol: string;
  readonly side: OrderSide;
  readonly quantity: number;
  readonly price: number;
  readonly notionalUsd: number;
  readonly feeUsd: number;
  readonly liquiditySide: LiquiditySide;
  readonly slippageBps: number;
  readonly timestampMs: number;
  readonly isPartial: boolean;
}

export interface RejectedCommand {
  readonly command: SimulatedCommand;
  readonly reason: string;
  readonly timestampMs: number;
}

export interface BarProcessedContext {
  readonly bar: SimulatedBar;
  readonly nowMs: number;
  readonly phase1Fills: readonly SimulatedFill[];
  readonly restingOrders: readonly RestingOrder[];
}

export interface MatchingStepResult {
  readonly fills: readonly SimulatedFill[];
  readonly acceptedOrders: readonly RestingOrder[];
  readonly cancelledOrderIds: readonly string[];
  readonly rejectedCommands: readonly RejectedCommand[];
  readonly restingOrderCount: number;
}

export interface FillPriceRequest {
  readonly side: OrderSide;
  readonly quantity: number;
  readonly referencePrice: number;
  readonly liquiditySide: LiquiditySide;
  readonly bar: SimulatedBar;
  readonly limitPrice?: number;
}

export interface FillPriceResult {
  readonly executedPrice: number;
  readonly slippageBps: number;
}

export interface FillModel {
  shouldFillLimitAtTouch(isStrictCross: boolean): boolean;
  computeFillQuantity(
    remainingQuantity: number,
    barVolume: number,
    usedBarVolume: number,
  ): number;
  computeExecutionPrice(request: FillPriceRequest): FillPriceResult;
}

export interface LatencyModel {
  getLatencyMs(kind: SimulatedCommand['kind']): number;
}

export interface FeeCalculation {
  readonly feeUsd: number;
  readonly feeBps: number;
  readonly liquiditySide: LiquiditySide;
}

export interface FeeModel {
  calculateFee(notionalUsd: number, liquiditySide: LiquiditySide): FeeCalculation;
}

export interface SimulatedMatchingEngineConfig {
  readonly pathMode?: BarPathMode;
  readonly fillModel?: FillModel;
  readonly latencyModel?: LatencyModel;
  readonly feeModel?: FeeModel;
}
