/**
 * Barrel exports for deterministic SimulatedMatchingEngine (ADR-001 paper/backtest only).
 */

export type {
  BarPathMode,
  BarPathPoint,
  BarPathStep,
  BarProcessedContext,
  CancelOrderCommand,
  FeeCalculation,
  FeeModel,
  FillModel,
  FillPriceRequest,
  FillPriceResult,
  InflightCommand,
  LatencyModel,
  LiquiditySide,
  MatchingStepResult,
  ModifyOrderCommand,
  OrderSide,
  OrderType,
  RejectedCommand,
  RestingOrder,
  SimulatedBar,
  SimulatedCommand,
  SimulatedFill,
  SimulatedMatchingEngineConfig,
  SimulatedOrder,
  SubmitOrderCommand,
} from './simulator-types';

export {
  buildBarOhlcPath,
  resolveBarPathMode,
  validateSimulatedBar,
} from './bar-ohlc-path';

export {
  FixedLatencyModel,
  MakerTakerFeeModel,
  SeededFillModel,
} from './fill-latency-fee-models';
export type {
  FixedLatencyModelConfig,
  MakerTakerFeeModelConfig,
  SeededFillModelConfig,
} from './fill-latency-fee-models';

export { SimulatedMatchingEngine } from './simulated-matching-engine';
