/**
 * cex-terrain-spies.mjs — Địa Hình (5-Terrain CEX Classifier) + Orthogonal 5-Spy Score (P2).
 *
 * Upgrades per Kongming audit:
 *   - Strictly evaluates CLOSED 4H candles (eliminates live repainting & partial-bar volume skew)
 *   - Supports 2-Way Breakouts (`breakoutDir: 'long' | 'short' | null`) for Perp Long + Short Kỳ Binh
 *   - Orthogonal 5-Spy: removed duplicate `trend4h` and free `singleVenue` point; replaced with
 *     1D Higher-Timeframe Trend (EMA120 on 4h = 20 days), closed-bar volume expansion,
 *     directional funding crowding guard, real cross-venue check, and Qwen4 macro digest.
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
 * 5-Terrain CEX Classifier on CLOSED 4H candles:
 *   - TUYET_DIA: Extreme vol > 140%, spread > 25bps, or >= 8% single-bar shock -> NO entries
 *   - TRANH_DIA: Net annual funding carry >= hurdle (15%/yr) -> 2-leg Delta-Neutral Carry
 *   - THONG_DIA: Clean 4h 2-way breakout (Long > 20-bar high w/ EMA20>=EMA50, or Short < 20-bar low w/ EMA20<=EMA50)
 *   - AI_DIA:    Extreme stretch (>2.5 ATR from EMA20)
 *   - QUAI_DIA:  Low-edge chop -> hold cash
 */
export function classifyCexTerrain({
  candles4h = [],
  spreadBps = 2,
  annualCarryBps = 0,
  carryHurdleBps = 1500,
} = {}) {
  const realVol = computeRealizedVolAnnualPct(candles4h, 20);
  const lastBar = candles4h[candles4h.length - 1];
  const barMovePct = lastBar && lastBar.open > 0 ? Math.abs(lastBar.close - lastBar.open) / lastBar.open : 0;

  if (spreadBps > 25 || realVol > 140 || barMovePct >= 0.08) {
    return {
      terrain: 'TUYET_DIA',
      tradeable: false,
      breakoutReady: false,
      breakoutDir: null,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: `Dead ground: vol=${realVol.toFixed(1)}% barMove=${(barMovePct * 100).toFixed(2)}% spread=${spreadBps.toFixed(1)}bps`,
    };
  }

  let breakoutDir = null;
  let breakoutReason = '';
  let exhaustionDetected = false;
  let exhaustionReason = '';

  if (candles4h.length >= 25) {
    const closes = candles4h.map((c) => c.close);
    const ema20 = computeEma(closes, 20);
    const ema50 = computeEma(closes, Math.min(50, closes.length));
    const atr = computeAtr(candles4h, 14);
    const lastClose = closes[closes.length - 1];
    const priorDonchian = computeDonchian(candles4h.slice(0, -1), 20);
    const atrPct = lastClose > 0 ? atr / lastClose : 0;

    if (atrPct >= 0.005) {
      if (lastClose > priorDonchian.high && ema20 >= ema50) {
        breakoutDir = 'long';
        breakoutReason = `Open LONG trend: 4h close ${lastClose.toFixed(2)} > 20-bar high ${priorDonchian.high.toFixed(2)}`;
      } else if (lastClose < priorDonchian.low && ema20 <= ema50) {
        breakoutDir = 'short';
        breakoutReason = `Open SHORT trend: 4h close ${lastClose.toFixed(2)} < 20-bar low ${priorDonchian.low.toFixed(2)}`;
      }
    }

    if (!breakoutDir && atr > 0 && Math.abs(lastClose - ema20) > 2.5 * atr) {
      exhaustionDetected = true;
      exhaustionReason = `Narrow exhaustion: |close-EMA20| > 2.5*ATR`;
    }
  }

  const breakoutReady = breakoutDir !== null;

  if (annualCarryBps >= carryHurdleBps) {
    return {
      terrain: 'TRANH_DIA',
      tradeable: true,
      breakoutReady,
      breakoutDir,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: `High-carry ground: annualCarry=+${annualCarryBps.toFixed(0)}bps >= hurdle ${carryHurdleBps}bps`,
    };
  }

  if (breakoutReady) {
    return {
      terrain: 'THONG_DIA',
      tradeable: true,
      breakoutReady: true,
      breakoutDir,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: breakoutReason,
    };
  }

  if (exhaustionDetected) {
    return {
      terrain: 'AI_DIA',
      tradeable: false,
      breakoutReady: false,
      breakoutDir: null,
      realizedVolPct: Math.round(realVol * 10) / 10,
      reason: exhaustionReason,
    };
  }

  return {
    terrain: 'QUAI_DIA',
    tradeable: false,
    breakoutReady: false,
    breakoutDir: null,
    realizedVolPct: Math.round(realVol * 10) / 10,
    reason: `Chop/low-edge ground (carry=${annualCarryBps.toFixed(0)}bps, vol=${realVol.toFixed(1)}%) — hold cash`,
  };
}

/**
 * Orthogonal 5-Spy Counter-Intelligence (ZERO duplicate `trend4h`, ZERO free `singleVenue` point):
 *   1. htf1dTrend:     Higher-timeframe 20-day trend (EMA120 on 4h bars) agrees with `direction`
 *   2. closedVolExp:   Latest CLOSED 4h bar volume >= 1.10x 20-bar avg volume
 *   3. fundingRoom:    Funding not crowded in `direction` (long: carry <= 50%/yr; short: carry >= -50%/yr)
 *   4. crossVenueOk:   REAL cross-venue gap <= 25 bps (0 pts if unavailable; decoy if > 25 bps)
 *   5. qwenMacro:      Slow-Loop Qwen4 :8093 regime (`trending` = +1, `high_vol_halt` = -1)
 */
export function evaluateCexFiveSpies({
  candles4h = [],
  direction = 'long',
  lastPrice = 0,
  annualCarryBps = 0,
  crossVenueMid = null,
  qwenRegime = 'ranging',
} = {}) {
  const spiesAligned = [];
  let score = 0;
  let decoyTrapDetected = false;

  // Spy #1: Higher-Timeframe 1D trend (EMA120 on 4h = 20 days)
  if (candles4h.length >= 60) {
    const closes = candles4h.map((c) => c.close);
    const htfEma = computeEma(closes, Math.min(120, closes.length));
    const curClose = closes[closes.length - 1];
    if ((direction === 'long' && curClose > htfEma) || (direction === 'short' && curClose < htfEma)) {
      score += 1;
      spiesAligned.push('htf1dTrend');
    }
  }

  // Spy #2: Closed-bar volume expansion (>= 1.10x 20-bar avg)
  if (candles4h.length >= 21) {
    const vols = candles4h.slice(-21, -1).map((c) => c.volume || 0);
    const avgVol = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
    const curVol = candles4h[candles4h.length - 1]?.volume || 0;
    if (avgVol > 0 && curVol >= avgVol * 1.1) {
      score += 1;
      spiesAligned.push('closedVolExp');
    }
  }

  // Spy #3: Directional funding crowding check
  if (direction === 'long') {
    if (annualCarryBps <= 5000 && annualCarryBps >= -1000) {
      score += 1;
      spiesAligned.push('fundingRoom');
    } else if (annualCarryBps > 8000) {
      decoyTrapDetected = true;
    }
  } else {
    if (annualCarryBps >= -5000 && annualCarryBps <= 2000) {
      score += 1;
      spiesAligned.push('fundingRoom');
    } else if (annualCarryBps < -8000) {
      decoyTrapDetected = true;
    }
  }

  // Spy #4: Real cross-venue agreement (NO free point when crossVenueMid is absent)
  if (crossVenueMid && lastPrice > 0) {
    const gapBps = (Math.abs(lastPrice - crossVenueMid) / lastPrice) * 10_000;
    if (gapBps <= 25) {
      score += 1;
      spiesAligned.push('crossVenueOk');
    } else {
      decoyTrapDetected = true;
    }
  }

  // Spy #5: Slow-Loop Qwen4 :8093 Macro Digest
  if (qwenRegime === 'trending') {
    score += 1;
    spiesAligned.push('qwenMacro');
  } else if (qwenRegime === 'high_vol_halt') {
    score -= 1;
  }

  return { score, spiesAligned, decoyTrapDetected };
}
