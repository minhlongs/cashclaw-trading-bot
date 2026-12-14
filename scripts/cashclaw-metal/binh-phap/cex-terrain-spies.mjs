/**
 * cex-terrain-spies.mjs — Địa Hình (5-Terrain CEX Classifier) + Dụng Gián (5-Spy Score).
 *
 * Mirrors PolyKit's `classifyMarketTerrain` & `evaluateFiveSpies`, computed deterministically
 * from real 4h OHLCV candles, bid/ask spread, funding rate, cross-venue mid, and slow-loop Qwen4 digest.
 */

export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = Number(values[0]) || 0;
  for (let i = 1; i < values.length; i += 1) {
    ema = (Number(values[i]) || ema) * k + ema * (1 - k);
  }
  return ema;
}

export function computeAtr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i += 1) {
    const prevClose = candles[i - 1].close;
    const { high, low } = candles[i];
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.length > 0 ? slice.reduce((a, b) => a + b, 0) / slice.length : 0;
}

/**
 * Annualized realized volatility (%) from 4h log returns (6 bars/day * 365 = 2190 bars/yr).
 */
export function computeRealizedVolAnnualPct(candles, period = 20) {
  if (!Array.isArray(candles) || candles.length < 3) return 50;
  const slice = candles.slice(-(period + 1));
  const rets = [];
  for (let i = 1; i < slice.length; i += 1) {
    const c0 = slice[i - 1].close;
    const c1 = slice[i].close;
    if (c0 > 0 && c1 > 0) rets.push(Math.log(c1 / c0));
  }
  if (rets.length < 2) return 50;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(2190) * 100;
}

export function computeDonchian(candles, period = 20) {
  const slice = candles.slice(-period);
  if (slice.length === 0) return { high: 0, low: 0 };
  let high = -Infinity;
  let low = Infinity;
  for (const c of slice) {
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
  }
  return { high, low };
}

/**
 * 5-Terrain CEX Classifier (Ch. 10/11 Địa Hình):
 *   - TUYET_DIA: Flash crash / extreme vol / wide spread -> NO new entries
 *   - TRANH_DIA: Net annual funding carry >= hurdle (15%/yr) -> 2-leg Delta-Neutral Carry
 *   - THONG_DIA: Clean 4h trend + breakout structure -> 4h Volatility Breakout
 *   - AI_DIA:    Deep exhaustion (>2.2 ATR below EMA20) -> watch only / defensive
 *   - QUAI_DIA:  Low-vol chop where VIP-0 fees eat scalps -> stay flat (cash)
 */
export function classifyCexTerrain({
  candles4h = [],
  spreadBps = 2,
  annualCarryBps = 0,
  carryHurdleBps = 1500,
} = {}) {
  const realVol = computeRealizedVolAnnualPct(candles4h, 20);
  const lastBar = candles4h[candles4h.length - 1];
  const barDropPct = lastBar && lastBar.open > 0 ? (lastBar.close - lastBar.open) / lastBar.open : 0;

  if (spreadBps > 25 || realVol > 130 || barDropPct <= -0.05) {
    return {
      terrain: 'TUYET_DIA',
      tradeable: false,
      breakoutReady: false,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: `Dead ground: vol=${realVol.toFixed(1)}% barDrop=${(barDropPct * 100).toFixed(2)}% spread=${spreadBps.toFixed(1)}bps`,
    };
  }

  let breakoutReady = false;
  let exhaustionDetected = false;
  let breakoutReason = '';
  let exhaustionReason = '';

  if (candles4h.length >= 25) {
    const closes = candles4h.map((c) => c.close);
    const ema20 = computeEma(closes, 20);
    const ema50 = computeEma(closes, Math.min(50, closes.length));
    const atr = computeAtr(candles4h, 14);
    const lastClose = closes[closes.length - 1];
    const priorDonchian = computeDonchian(candles4h.slice(0, -1), 20);

    if (lastClose > priorDonchian.high && ema20 >= ema50 && atr / lastClose >= 0.006) {
      breakoutReady = true;
      breakoutReason = `Open trend: 4h breakout >${priorDonchian.high.toFixed(2)} (EMA20>=EMA50, ATR=${((atr / lastClose) * 100).toFixed(2)}%)`;
    } else if (atr > 0 && lastClose < ema20 - 2.2 * atr) {
      exhaustionDetected = true;
      exhaustionReason = `Narrow exhaustion: close ${lastClose.toFixed(2)} < EMA20-2.2*ATR`;
    }
  }

  if (annualCarryBps >= carryHurdleBps) {
    return {
      terrain: 'TRANH_DIA',
      tradeable: true,
      breakoutReady,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: `High-carry ground: annualCarry=+${annualCarryBps.toFixed(0)}bps >= hurdle ${carryHurdleBps}bps`,
    };
  }

  if (breakoutReady) {
    return {
      terrain: 'THONG_DIA',
      tradeable: true,
      breakoutReady: true,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: breakoutReason,
    };
  }

  if (exhaustionDetected) {
    return {
      terrain: 'AI_DIA',
      tradeable: false,
      breakoutReady: false,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: exhaustionReason,
    };
  }

  return {
    terrain: 'QUAI_DIA',
    tradeable: false,
    breakoutReady: false,
    realizedVolPct: Math.round(realVol * 10) / 10,
    reason: `Chop/low-edge ground (carry=${annualCarryBps.toFixed(0)}bps, vol=${realVol.toFixed(1)}%) — hold cash`,
  };
}

/**
 * 5-Spy CEX Counter-Intelligence (Ch. 13 Dụng Gián):
 *   1. trend4h:     EMA20 > EMA50 & close > prior 20-bar high
 *   2. volVolume:   Latest 4h volume >= 1.1x 20-bar avg volume
 *   3. funding:     Carry not overheated (< 60%/yr crowding) and >= 0
 *   4. crossVenue:  Cross-venue price divergence < 25 bps (detects stale/bad feed decoy)
 *   5. qwenMacro:   Slow-Loop Qwen4 :8093 regime (strictly 1/5 vote, never a single point of failure)
 */
export function evaluateCexFiveSpies({
  candles4h = [],
  lastPrice = 0,
  annualCarryBps = 0,
  crossVenueMid = null,
  qwenRegime = 'ranging',
} = {}) {
  const spiesAligned = [];
  let score = 0;
  let decoyTrapDetected = false;

  if (candles4h.length >= 21) {
    const closes = candles4h.map((c) => c.close);
    const ema20 = computeEma(closes, 20);
    const ema50 = computeEma(closes, Math.min(50, closes.length));
    const priorHigh = computeDonchian(candles4h.slice(0, -1), 20).high;
    if (closes[closes.length - 1] > priorHigh && ema20 >= ema50) {
      score += 1;
      spiesAligned.push('trend4h');
    }
    const vols = candles4h.slice(-21, -1).map((c) => c.volume || 0);
    const avgVol = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
    const curVol = candles4h[candles4h.length - 1]?.volume || 0;
    if (avgVol > 0 && curVol >= avgVol * 1.05) {
      score += 1;
      spiesAligned.push('volume4h');
    }
  }

  if (annualCarryBps >= 0 && annualCarryBps <= 6000) {
    score += 1;
    spiesAligned.push('fundingHealthy');
  } else if (annualCarryBps > 8000) {
    // Extremely crowded longs -> breakout decoy trap
    decoyTrapDetected = true;
  }

  if (crossVenueMid && lastPrice > 0) {
    const gapBps = (Math.abs(lastPrice - crossVenueMid) / lastPrice) * 10_000;
    if (gapBps <= 25) {
      score += 1;
      spiesAligned.push('crossVenueOk');
    } else {
      decoyTrapDetected = true;
    }
  } else {
    // Neutral when single-venue backtest
    score += 1;
    spiesAligned.push('singleVenue');
  }

  if (qwenRegime === 'trending') {
    score += 1;
    spiesAligned.push('qwenMacro');
  } else if (qwenRegime === 'high_vol_halt') {
    score -= 1;
  }

  return { score, spiesAligned, decoyTrapDetected };
}
