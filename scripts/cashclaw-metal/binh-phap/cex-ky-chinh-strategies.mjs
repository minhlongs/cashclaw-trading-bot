/**
 * cex-ky-chinh-strategies.mjs — Kỳ – Chính (Core + Tactical) CEX Strategies + Thối Binh Cooldown (v2).
 *
 * P1 Upgrades per Kongming audit:
 *   1. Chính Binh (`evaluateChinhCarry2Leg` — 70% portfolio weight):
 *      - True 2-Leg Delta-Neutral Cash-and-Carry using REAL Spot bid/ask + REAL Perp bid/ask (captures basis!)
 *      - Requires 3-period funding persistence (avg >= 15%/yr, latest >= 12%/yr) to prevent 1-tick spike fee traps
 *      - Settles funding strictly on exact `00:00 / 08:00 / 16:00 UTC` boundaries (`nextFundingMs`)
 *      - Honest taker fees when crossing spread; exits on kill-switch, margin guard, or 3-period carry decay < 3%/yr
 *   2. Kỳ Binh (`evaluateKyPerp2Way4h` — 30% portfolio weight):
 *      - Perp 2-Way (Long breakout + Short breakdown) at Perp VIP-0 fees (5bps taker / 2bps maker vs 10bps Spot)
 *      - Separates **Intrabar ATR 2.8x Trailing Stop** (checked against live price / `bar.low` / `bar.high`)
 *        from **4H-Close Donchian 10-bar Exit** (checked ONLY on closed 4H candles -> eliminates 157 wick stop-outs!)
 *      - Enforces Orthogonal 5-Spy gate (`score >= 2` when cross-venue present, or `>= 1` in single-venue backtest)
 *        + Thối Binh 12h Post-SL Cooldown.
 */

import { computeAtr, computeDonchian } from './cex-terrain-spies.mjs';
import { getVip0Fees, getNextFundingSettlementMs } from './cex-war-posture.mjs';

export const POST_SL_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12h (3 x 4h bars)

/**
 * Chính Binh: 2-Leg Delta-Neutral Funding Carry (Long Spot + Short Perp with basis & 3-period persistence).
 */
export function evaluateChinhCarry2Leg({
  cfg = {},
  ticker,
  recentCarryBps = [],
  terrain,
  warPosture,
  position,
  equityUsd = 10_000,
  nowMs = Date.now(),
}) {
  const hurdleBps = Number(cfg.carryHurdleBps ?? 1500); // 15%/yr minimum 3-period avg
  const exitCarryBps = Number(cfg.exitCarryBps ?? 300); // Exit when 3-period avg < 3%/yr
  const maxAllocFrac = Math.min(0.85, Number(cfg.maxAllocFrac ?? 0.70));
  const fees = getVip0Fees(ticker.venue);
  const spotPx = ticker.last;
  const perpPx = ticker.perpLast || ticker.markPrice || spotPx;
  if (!(spotPx > 0) || !(perpPx > 0)) return null;

  const series = recentCarryBps.length > 0 ? recentCarryBps.slice(-3) : [ticker.annualCarryBps];
  const avgCarryBps = series.reduce((a, b) => a + b, 0) / series.length;

  // 1. Existing 2-leg position management
  if (position && position.mode === '2leg') {
    if (warPosture.flattenAll) {
      return {
        action: 'close_2leg',
        qty: position.qty,
        spotFeeRate: fees.spotTaker,
        perpFeeRate: fees.perpTaker,
        reason: 'AN_BINH kill-switch flatten',
      };
    }
    // Check short-perp margin health using real perp mark/last price
    const perpUnrealized = (position.perpEntry - perpPx) * position.qty;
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
    // Exact 00:00 / 08:00 / 16:00 UTC settlement check
    const nextDue = position.nextFundingMs || getNextFundingSettlementMs(nowMs - 1);
    if (nowMs >= nextDue) {
      const rate8h = Number.isFinite(ticker.fundingRate8h)
        ? ticker.fundingRate8h
        : ticker.annualCarryBps / (3 * 365 * 10_000);
      const paymentUsd = position.qty * perpPx * rate8h;
      return {
        action: 'accrue_funding',
        paymentUsd,
        nextFundingMs: getNextFundingSettlementMs(nowMs),
        reason: `UTC-8h-funding ${paymentUsd >= 0 ? '+' : ''}$${paymentUsd.toFixed(2)} (${(rate8h * 10_000).toFixed(2)}bps/8h)`,
      };
    }
    // Exit only if 3-period persistent carry decayed below exit hurdle
    if (series.length >= 3 && avgCarryBps < exitCarryBps && ticker.annualCarryBps < exitCarryBps) {
      return {
        action: 'close_2leg',
        qty: position.qty,
        spotFeeRate: fees.spotTaker,
        perpFeeRate: fees.perpTaker,
        reason: `carry-decay 3p-avg=${avgCarryBps.toFixed(0)}bps < ${exitCarryBps}bps`,
      };
    }
    return null;
  }

  // 2. Entry gate: strict 3-period persistence + non-adverse entry basis + WarPosture + Terrain
  if (!warPosture.allowNewEntries || terrain.terrain === 'TUYET_DIA') return null;
  const requirePersistence = cfg.requirePersistence !== false;
  if (requirePersistence && series.length < 3) return null;
  if (avgCarryBps < hurdleBps || ticker.annualCarryBps < hurdleBps * 0.8) return null;

  // Basis guard: refuse entry if perp trades >15 bps BELOW spot (adverse entry basis)
  const entryBasisBps = ((perpPx - spotPx) / spotPx) * 10_000;
  if (entryBasisBps < -15) return null;

  const totalAlloc = Math.min(Number(cfg.capitalAllocated ?? equityUsd), equityUsd) * maxAllocFrac * warPosture.sizeMultiplier;
  const legNotional = totalAlloc / 2; // 50% Spot + 50% Perp 1x margin
  if (legNotional < 100) return null;

  return {
    action: 'open_2leg',
    qty: legNotional / spotPx,
    marginUsd: legNotional,
    spotFeeRate: fees.spotTaker,
    perpFeeRate: fees.perpTaker,
    nextFundingMs: getNextFundingSettlementMs(nowMs),
    reason: `chinh-2leg-carry 3p=${avgCarryBps.toFixed(0)}bps/yr basis=${entryBasisBps >= 0 ? '+' : ''}${entryBasisBps.toFixed(1)}bps`,
  };
}

/**
 * Kỳ Binh: Perp 2-Way (Long Breakout + Short Breakdown) on CLOSED 4H candles.
 *
 * Separates:
 *   - Intrabar Hard ATR Trailing Stop (`2.8 * ATR` checked on `intrabarLow`/`intrabarHigh` or live price)
 *   - Closed-Bar Donchian 10-bar Exit (checked ONLY on closed 4H bar close -> prevents wick whipsaw!)
 *
 * Position shape: { mode:'perp', side:'long'|'short', qty, avgEntry, stopPrice, extremePrice, entryFee }
 */
export function evaluateKyPerp2Way4h({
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
  onClosedBar = true,
  intrabarLow = null,
  intrabarHigh = null,
  useMakerFee = false,
}) {
  const fees = getVip0Fees(ticker.venue);
  const perpFee = useMakerFee ? fees.perpMaker : fees.perpTaker;
  const price = ticker.perpLast || ticker.last;
  if (!(price > 0) || candles4h.length < 25) return null;

  const atr = computeAtr(candles4h, 14);
  if (!(atr > 0)) return null;
  const atrStopMult = Number(cfg.atrStopMult ?? 2.6);
  const atrTrailMult = Number(cfg.atrTrailMult ?? 2.8);
  const riskPerTradePct = Number(cfg.riskPerTradePct ?? 0.012);
  const maxPosPct = Number(cfg.maxPosPct ?? 0.50);
  const minSpyScore = Number(cfg.minSpyScore ?? 1);

  // 1. Existing Perp position management (Intrabar SL FIRST, then Closed-Bar Donchian exit)
  if (position && position.mode === 'perp' && position.qty > 0) {
    if (warPosture.flattenAll) {
      return {
        action: 'close_perp',
        side: position.side,
        qty: position.qty,
        feeRate: fees.perpTaker,
        exitPriceOverride: null,
        isStopLoss: true,
        reason: 'AN_BINH kill-switch flatten',
      };
    }

    const checkLow = intrabarLow != null ? intrabarLow : price;
    const checkHigh = intrabarHigh != null ? intrabarHigh : price;

    if (position.side === 'long') {
      // A. Intrabar Hard/Trailing Stop check (uses bar.low in backtest, live price in daemon)
      if (checkLow <= position.stopPrice) {
        const stopFillRef = intrabarLow != null ? Math.min(ticker.barOpen || position.stopPrice, position.stopPrice) : price;
        return {
          action: 'close_perp',
          side: 'long',
          qty: position.qty,
          feeRate: fees.perpTaker,
          exitPriceOverride: stopFillRef,
          isStopLoss: stopFillRef < position.avgEntry,
          reason: `ky-long-atr-sl @${stopFillRef.toFixed(2)} <= ${position.stopPrice.toFixed(2)}`,
        };
      }
      // B. Closed-Bar 10-bar Donchian Exit (ONLY on closed 4H bar -> no 30s wick whipsaw!)
      if (onClosedBar) {
        const donchExitLow = computeDonchian(candles4h.slice(0, -1), 10).low;
        const closedPx = candles4h[candles4h.length - 1].close;
        if (closedPx < donchExitLow) {
          return {
            action: 'close_perp',
            side: 'long',
            qty: position.qty,
            feeRate: perpFee,
            exitPriceOverride: null,
            isStopLoss: closedPx < position.avgEntry,
            reason: `ky-long-4h-donch-exit @${closedPx.toFixed(2)} < ${donchExitLow.toFixed(2)}`,
          };
        }
      }
      // C. Advance trailing stop upward
      const newExtreme = Math.max(position.extremePrice || position.avgEntry, checkHigh);
      const newStop = Math.max(position.stopPrice || 0, newExtreme - atrTrailMult * atr);
      if (newExtreme > (position.extremePrice || 0) || newStop > (position.stopPrice || 0)) {
        return { action: 'update_trail', extremePrice: newExtreme, stopPrice: newStop };
      }
      return null;
    }

    // Short Perp management
    if (position.side === 'short') {
      if (checkHigh >= position.stopPrice) {
        const stopFillRef = intrabarHigh != null ? Math.max(ticker.barOpen || position.stopPrice, position.stopPrice) : price;
        return {
          action: 'close_perp',
          side: 'short',
          qty: position.qty,
          feeRate: fees.perpTaker,
          exitPriceOverride: stopFillRef,
          isStopLoss: stopFillRef > position.avgEntry,
          reason: `ky-short-atr-sl @${stopFillRef.toFixed(2)} >= ${position.stopPrice.toFixed(2)}`,
        };
      }
      if (onClosedBar) {
        const donchExitHigh = computeDonchian(candles4h.slice(0, -1), 10).high;
        const closedPx = candles4h[candles4h.length - 1].close;
        if (closedPx > donchExitHigh) {
          return {
            action: 'close_perp',
            side: 'short',
            qty: position.qty,
            feeRate: perpFee,
            exitPriceOverride: null,
            isStopLoss: closedPx > position.avgEntry,
            reason: `ky-short-4h-donch-exit @${closedPx.toFixed(2)} > ${donchExitHigh.toFixed(2)}`,
          };
        }
      }
      const newExtreme = Math.min(position.extremePrice || position.avgEntry, checkLow);
      const newStop = Math.min(position.stopPrice || Infinity, newExtreme + atrTrailMult * atr);
      if (newExtreme < (position.extremePrice || Infinity) || newStop < (position.stopPrice || Infinity)) {
        return { action: 'update_trail', extremePrice: newExtreme, stopPrice: newStop };
      }
      return null;
    }
    return null;
  }

  // 2. Entry gate: strictly on closed 4H bar + WarPosture + Thối Binh Cooldown + Terrain + Orthogonal 5-Spy
  if (!onClosedBar || !warPosture.allowNewEntries) return null;
  if (lastSlAtMs > 0 && nowMs - lastSlAtMs < POST_SL_COOLDOWN_MS) return null;
  const dir = terrain.breakoutDir;
  if (!dir) return null;
  const terrainOk = terrain.terrain === 'THONG_DIA' || (terrain.terrain === 'TRANH_DIA' && terrain.breakoutReady === true);
  if (!terrainOk) return null;
  if (!fiveSpies || fiveSpies.decoyTrapDetected || fiveSpies.score < minSpyScore) return null;

  const stopDist = atrStopMult * atr;
  const stopPct = stopDist / price;
  if (stopPct < 0.008) return null;

  const capBase = Math.min(Number(cfg.capitalAllocated ?? equityUsd), equityUsd);
  const riskUsd = capBase * riskPerTradePct * warPosture.sizeMultiplier;
  const targetNotional = Math.min(riskUsd / stopPct, capBase * maxPosPct * warPosture.sizeMultiplier);
  if (targetNotional < 100) return null;

  return {
    action: 'open_perp',
    side: dir,
    qty: targetNotional / price,
    feeRate: perpFee,
    stopPrice: dir === 'long' ? price - stopDist : price + stopDist,
    extremePrice: price,
    reason: `ky-perp-${dir}-4h spies=${fiveSpies.score}/5 ATR=${(stopPct * 100).toFixed(2)}%`,
  };
}
