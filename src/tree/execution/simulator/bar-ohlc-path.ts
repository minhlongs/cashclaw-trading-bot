/**
 * Deterministic intrabar OHLC price-path generator.
 * All path points are timestamped at bar.closeTimeMs (ts_init = bar_close)
 * to guarantee zero lookahead in bar-based simulation.
 */

import type { BarPathMode, BarPathPoint, SimulatedBar } from './simulator-types';

function assertPositiveFinite(value: number, field: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`INVALID_BAR_${field}: ${value}`);
  }
}

export function validateSimulatedBar(bar: SimulatedBar): void {
  if (!bar.symbol || bar.symbol.trim().length === 0) {
    throw new Error('INVALID_BAR_SYMBOL');
  }
  assertPositiveFinite(bar.open, 'OPEN');
  assertPositiveFinite(bar.high, 'HIGH');
  assertPositiveFinite(bar.low, 'LOW');
  assertPositiveFinite(bar.close, 'CLOSE');

  if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) {
    throw new Error(
      `INVALID_BAR_OHLC_ENVELOPE: O=${bar.open} H=${bar.high} L=${bar.low} C=${bar.close}`,
    );
  }
  if (!Number.isFinite(bar.volume) || bar.volume < 0) {
    throw new Error(`INVALID_BAR_VOLUME: ${bar.volume}`);
  }
  if (!Number.isFinite(bar.openTimeMs) || !Number.isFinite(bar.closeTimeMs)) {
    throw new Error('INVALID_BAR_TIMESTAMPS');
  }
  if (bar.closeTimeMs < bar.openTimeMs) {
    throw new Error(`INVALID_BAR_TIME_RANGE: open=${bar.openTimeMs} > close=${bar.closeTimeMs}`);
  }
}

export function resolveBarPathMode(
  bar: SimulatedBar,
  mode: BarPathMode,
): 'OHLC' | 'OLHC' {
  if (mode === 'OHLC' || mode === 'OLHC') {
    return mode;
  }
  const distToLow = Math.abs(bar.open - bar.low);
  const distToHigh = Math.abs(bar.open - bar.high);
  return distToLow <= distToHigh ? 'OLHC' : 'OHLC';
}

export function buildBarOhlcPath(
  bar: SimulatedBar,
  mode: BarPathMode = 'ADAPTIVE',
): readonly BarPathPoint[] {
  validateSimulatedBar(bar);
  const resolved = resolveBarPathMode(bar, mode);
  const ts = Math.trunc(bar.closeTimeMs);

  if (resolved === 'OHLC') {
    return [
      { step: 'OPEN', price: bar.open, timestampMs: ts },
      { step: 'HIGH', price: bar.high, timestampMs: ts },
      { step: 'LOW', price: bar.low, timestampMs: ts },
      { step: 'CLOSE', price: bar.close, timestampMs: ts },
    ];
  }

  return [
    { step: 'OPEN', price: bar.open, timestampMs: ts },
    { step: 'LOW', price: bar.low, timestampMs: ts },
    { step: 'HIGH', price: bar.high, timestampMs: ts },
    { step: 'CLOSE', price: bar.close, timestampMs: ts },
  ];
}
