/**
 * cex-war-posture.mjs — Thủy Kế / Quân Hình (4-State Deterministic CEX WarPosture)
 * + Honest VIP-0 Exchange Fee Schedule & Slippage Model.
 *
 * Mirrors PolyKit's `poly-binh-phap-engine.ts` (`computeWarPosture`), adapted for CEX:
 *   - Runs in <1ms with ZERO LLM calls on the hot-path
 *   - Enforces portfolio-level Hard Kill-Switch (daily loss <= -3% OR MTM DD <= -10%)
 */

export const VIP0_FEES = Object.freeze({
  binance: Object.freeze({ spotMaker: 0.001, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.0005 }),
  okx: Object.freeze({ spotMaker: 0.0008, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.0005 }),
  bybit: Object.freeze({ spotMaker: 0.001, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.00055 }),
});

export function getVip0Fees(exchange) {
  return VIP0_FEES[String(exchange || 'binance').toLowerCase()] || VIP0_FEES.binance;
}

/**
 * Honest execution slippage in basis points:
 *   base 1.5 bps + half spread + realized volatility surcharge.
 */
export function computeSlippageBps(spreadBps = 2, realizedVolAnnualPct = 50) {
  const sp = Math.max(0, Number.isFinite(spreadBps) ? spreadBps : 2);
  const vol = Math.max(0, Number.isFinite(realizedVolAnnualPct) ? realizedVolAnnualPct : 50);
  const volSurcharge = Math.max(0, (vol - 40) * 0.05);
  return Math.round((1.5 + sp * 0.5 + volSurcharge) * 100) / 100;
}

/**
 * Honest fill price: buys cross the ask + slippage, sells cross the bid - slippage.
 */
export function computeHonestFillPrice({ side, bid, ask, last, slippageBps = 2 }) {
  const refAsk = Number.isFinite(ask) && ask > 0 ? ask : last;
  const refBid = Number.isFinite(bid) && bid > 0 ? bid : last;
  const slip = Math.max(0, slippageBps) / 10_000;
  if (side === 'buy') return refAsk * (1 + slip);
  return refBid * (1 - slip);
}

/**
 * 4-State Sun Tzu WarPosture (TONG_CONG | CHINH_CHIEN | PHONG_NGU | AN_BINH).
 * Deterministic risk gate — never waits for a 20m LLM advisor to save the portfolio.
 */
export function computeCexWarPosture({
  dailyRealizedPnl = 0,
  openMtmPnl = 0,
  equityUsd = 10_000,
  peakEquityUsd = 10_000,
  maxDailyLossPct = 0.03,
  maxMtmDdPct = 0.10,
} = {}) {
  const rawEq = Number(equityUsd);
  const eq = Number.isFinite(rawEq) ? Math.max(1, rawEq) : 10_000;
  const rawPeak = Number(peakEquityUsd);
  const peak = Number.isFinite(rawPeak) ? Math.max(eq, rawPeak) : eq;
  const dailyTotal = (Number(dailyRealizedPnl) || 0) + (Number(openMtmPnl) || 0);
  const dailyLossPct = dailyTotal < 0 ? Math.abs(dailyTotal) / eq : 0;
  const mtmDdPct = peak > 0 ? Math.max(0, (peak - eq) / peak) : 0;

  if (dailyLossPct >= maxDailyLossPct || mtmDdPct >= maxMtmDdPct) {
    return {
      mode: 'AN_BINH',
      killSwitchTriggered: true,
      flattenAll: true,
      allowNewEntries: false,
      sizeMultiplier: 0,
      dailyLossPct,
      mtmDdPct,
      rationale: `KILL-SWITCH: daily=${(dailyLossPct * 100).toFixed(2)}% (cap ${(maxDailyLossPct * 100).toFixed(1)}%) or MTM DD=${(mtmDdPct * 100).toFixed(2)}% (cap ${(maxMtmDdPct * 100).toFixed(1)}%) -> flatten all & hold cash`,
    };
  }

  if (dailyLossPct >= maxDailyLossPct * 0.5 || mtmDdPct >= maxMtmDdPct * 0.5) {
    return {
      mode: 'PHONG_NGU',
      killSwitchTriggered: false,
      flattenAll: false,
      allowNewEntries: true,
      sizeMultiplier: 0.5,
      dailyLossPct,
      mtmDdPct,
      rationale: `Defensive: daily=-${(dailyLossPct * 100).toFixed(2)}% MTM DD=${(mtmDdPct * 100).toFixed(2)}% -> half size (0.5x)`,
    };
  }

  if (dailyTotal >= eq * 0.015 && mtmDdPct < 0.02) {
    return {
      mode: 'TONG_CONG',
      killSwitchTriggered: false,
      flattenAll: false,
      allowNewEntries: true,
      sizeMultiplier: 1.25,
      dailyLossPct,
      mtmDdPct,
      rationale: `Press advantage: daily=+$${dailyTotal.toFixed(2)} & DD<2% -> 1.25x sizing`,
    };
  }

  return {
    mode: 'CHINH_CHIEN',
    killSwitchTriggered: false,
    flattenAll: false,
    allowNewEntries: true,
    sizeMultiplier: 1.0,
    dailyLossPct,
    mtmDdPct,
    rationale: `Standard engagement: daily=${dailyTotal >= 0 ? '+' : ''}$${dailyTotal.toFixed(2)} MTM DD=${(mtmDdPct * 100).toFixed(2)}%`,
  };
}
