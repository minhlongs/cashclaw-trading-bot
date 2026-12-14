/**
 * cex-ky-chinh-strategies.mjs — Kỳ – Chính (Core + Tactical) CEX Strategies + Thối Binh Cooldown.
 *
 * Replaces all 3 VIP-0 fee-burning scalpers (12bps grid, 12bps volDCA, 3m mean_reversion):
 *   1. Chính Binh (`chinh_carry_2leg`):
 *      - True 2-Leg Delta-Neutral Cash-and-Carry (Long Spot @ ask + Short Perp @ bid)
 *      - Only enters when Net Annualized Carry >= 1500 bps (15%/yr) — beats 5% T-bills + 4-leg fees
 *      - Accrues real 8h funding every 28.8M ms; monitors short-perp margin/liquidation distance
 *      - Sits cleanly in CASH when funding is low (e.g. 2%/yr)
 *   2. Kỳ Binh (`ky_breakout_4h`):
 *      - 4H Volatility-Targeted Donchian Breakout (wave amplitude 2%-6% >> 0.20% VIP-0 round-trip fee)
 *      - Enters ONLY on `THONG_DIA` + `fiveSpies.score >= 2` + `!decoyTrapDetected`
 *      - Hard ATR Trailing Stop-Loss (2.2 * ATR) + initial hard stop (2.0 * ATR)
 *      - Thối Binh (Post-SL Cooldown): 12 hours (3 x 4h bars) after a stop-loss before re-entering
 */

import { computeAtr, computeDonchian } from './cex-terrain-spies.mjs';
import { getVip0Fees } from './cex-war-posture.mjs';

export const FUNDING_INTERVAL_MS = 8 * 60 * 60 * 1000; // 8 hours
export const POST_SL_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours (3 x 4h bars)

/**
 * Evaluate Chính Binh: 2-Leg Delta-Neutral Funding Carry.
 * State shape: { mode:'2leg', qty, spotEntry, perpEntry, marginUsd, lastFundingMs, accruedFundingUsd }
 */
export function evaluateChinhCarry2Leg({
  cfg = {},
  ticker,
  terrain,
  warPosture,
  position,
  equityUsd = 10_000,
  nowMs = Date.now(),
}) {
  const hurdleBps = Number(cfg.carryHurdleBps ?? 1500); // 15%/yr minimum
  const exitCarryBps = Number(cfg.exitCarryBps ?? 300); // Exit below 3%/yr
  const maxAllocFrac = Math.min(0.45, Number(cfg.maxAllocFrac ?? 0.30));
  const fees = getVip0Fees(ticker.venue);
  const price = ticker.last;
  if (!(price > 0)) return null;

  // 1. Existing 2-leg position management
  if (position && position.mode === '2leg') {
    // Hard Kill-Switch flatten
    if (warPosture.flattenAll) {
      return {
        action: 'close_2leg',
        qty: position.qty,
        spotFeeRate: fees.spotTaker,
        perpFeeRate: fees.perpTaker,
        reason: `AN_BINH kill-switch flatten`,
      };
    }
    // Check short-perp margin health (if spot rallied > +35% against 1x short margin, close to protect)
    const perpUnrealized = (position.perpEntry - price) * position.qty;
    const marginRemaining = position.marginUsd + perpUnrealized;
    if (marginRemaining <= position.marginUsd * 0.35) {
      return {
        action: 'close_2leg',
        qty: position.qty,
        spotFeeRate: fees.spotTaker,
        perpFeeRate: fees.perpTaker,
        reason: `short-perp margin guard (rem=${((marginRemaining / position.marginUsd) * 100).toFixed(0)}%)`,
      };
    }
    // Exit if funding decayed below exit hurdle
    if (ticker.annualCarryBps < exitCarryBps) {
      return {
        action: 'close_2leg',
        qty: position.qty,
        spotFeeRate: fees.spotMaker,
        perpFeeRate: fees.perpMaker,
        reason: `carry-decay ${ticker.annualCarryBps.toFixed(0)}bps < ${exitCarryBps}bps`,
      };
    }
    // Accrue 8h funding if interval elapsed
    if (nowMs - (position.lastFundingMs || nowMs) >= FUNDING_INTERVAL_MS) {
      const rate8h = ticker.annualCarryBps / (3 * 365 * 10_000);
      const paymentUsd = position.qty * price * rate8h;
      return {
        action: 'accrue_funding',
        paymentUsd,
        reason: `8h-funding ${paymentUsd >= 0 ? '+' : ''}$${paymentUsd.toFixed(2)} (${ticker.annualCarryBps.toFixed(0)}bps/yr)`,
      };
    }
    return null;
  }

  // 2. Entry gate: strict hurdle + WarPosture + Terrain
  if (!warPosture.allowNewEntries || terrain.terrain === 'TUYET_DIA') return null;
  if (ticker.annualCarryBps < hurdleBps) return null;

  // Capital split 50% Spot + 50% Short Perp Margin -> leg notional = totalAlloc / 2
  const totalAlloc = Math.min(Number(cfg.capitalAllocated ?? equityUsd), equityUsd) * maxAllocFrac * warPosture.sizeMultiplier;
  const legNotional = totalAlloc / 2;
  if (legNotional < 100) return null;

  return {
    action: 'open_2leg',
    qty: legNotional / price,
    marginUsd: legNotional,
    spotFeeRate: fees.spotTaker,
    perpFeeRate: fees.perpTaker,
    reason: `chinh-2leg-carry +${ticker.annualCarryBps.toFixed(0)}bps/yr (spot+short-perp)`,
  };
}

/**
 * Evaluate Kỳ Binh: 4H Volatility-Targeted Donchian Breakout + ATR Trailing Stop + Thối Binh Cooldown.
 * State shape: { mode:'spot', qty, avgEntry, stopPrice, peakPrice, lastSlAtMs }
 */
export function evaluateKyBreakout4h({
  cfg = {},
  ticker,
  candles4h = [],
  terrain,
  fiveSpies,
  warPosture,
  position,
  lastSlAtMs = 0,
  equityUsd = 10_000,
  nowMs = Date.now(),
}) {
  const fees = getVip0Fees(ticker.venue);
  const price = ticker.last;
  if (!(price > 0) || candles4h.length < 22) return null;

  const atr = computeAtr(candles4h, 14);
  if (!(atr > 0)) return null;
  const atrStopMult = Number(cfg.atrStopMult ?? 2.0);
  const atrTrailMult = Number(cfg.atrTrailMult ?? 2.2);
  const riskPerTradePct = Number(cfg.riskPerTradePct ?? 0.01); // 1% equity risk per trade
  const maxPosPct = Number(cfg.maxPosPct ?? 0.35);

  // 1. Existing position: update trailing stop & check exits
  if (position && position.mode === 'spot' && position.qty > 0) {
    if (warPosture.flattenAll) {
      return {
        action: 'sell_spot',
        qty: position.qty,
        feeRate: fees.spotTaker,
        isStopLoss: true,
        reason: 'AN_BINH kill-switch flatten',
      };
    }
    const newPeak = Math.max(position.peakPrice || position.avgEntry, price);
    const trailingStop = Math.max(position.stopPrice || 0, newPeak - atrTrailMult * atr);
    const donchianExit = computeDonchian(candles4h.slice(0, -1), 10).low;
    const effectiveStop = Math.max(trailingStop, donchianExit);

    if (price <= effectiveStop) {
      const isLoss = price < position.avgEntry;
      return {
        action: 'sell_spot',
        qty: position.qty,
        feeRate: fees.spotTaker,
        isStopLoss: isLoss,
        reason: isLoss
          ? `ky-atr-sl @${price.toFixed(2)} <= ${effectiveStop.toFixed(2)}`
          : `ky-trail-tp @${price.toFixed(2)} <= ${effectiveStop.toFixed(2)}`,
      };
    }

    // Return peak/stop update signal (no order, just state refresh)
    if (newPeak > (position.peakPrice || 0) || trailingStop > (position.stopPrice || 0)) {
      return { action: 'update_trail', peakPrice: newPeak, stopPrice: trailingStop };
    }
    return null;
  }

  // 2. Entry gates: WarPosture + Thối Binh Cooldown + Terrain + 5-Spy
  if (!warPosture.allowNewEntries) return null;
  if (lastSlAtMs > 0 && nowMs - lastSlAtMs < POST_SL_COOLDOWN_MS) return null;
  const terrainAllowsBreakout =
    terrain.terrain === 'THONG_DIA' || (terrain.terrain === 'TRANH_DIA' && terrain.breakoutReady === true);
  if (!terrainAllowsBreakout) return null;
  if (!fiveSpies || fiveSpies.decoyTrapDetected || fiveSpies.score < 2) return null;

  const stopDist = atrStopMult * atr;
  const stopPct = stopDist / price;
  if (stopPct < 0.008) return null; // avoid noise-tight stops smaller than 4x VIP-0 fees

  const capBase = Math.min(Number(cfg.capitalAllocated ?? equityUsd), equityUsd);
  const riskUsd = capBase * riskPerTradePct * warPosture.sizeMultiplier;
  const targetNotional = Math.min(riskUsd / stopPct, capBase * maxPosPct * warPosture.sizeMultiplier);
  if (targetNotional < 100) return null;

  return {
    action: 'buy_spot',
    qty: targetNotional / price,
    feeRate: fees.spotTaker,
    stopPrice: price - stopDist,
    peakPrice: price,
    reason: `ky-4h-breakout spies=${fiveSpies.score}/5 ATR=${(stopPct * 100).toFixed(2)}%`,
  };
}
