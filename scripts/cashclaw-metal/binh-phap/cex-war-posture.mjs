/**
 * cex-war-posture.mjs — Thủy Kế / Quân Hình (4-State Deterministic CEX WarPosture)
 * + Honest VIP-0 Exchange Fee Schedule, Slippage Model, and Exact UTC Funding Schedule.
 *
 * P0 Upgrades:
 *   - Unified `DEFAULT_MAX_MTM_DD_PCT = 0.12` between live daemon and backtest
 *   - `AN_BINH` 72h cooldown + half-size recovery (eliminates permanent deadlock!)
 *   - Intraday daily loss computed strictly from `equityNow - equityAtUtcMidnight`
 *   - Exact 00:00 / 08:00 / 16:00 UTC funding settlement boundary helper
 */

export const DEFAULT_MAX_DAILY_LOSS_PCT = 0.03;
export const DEFAULT_MAX_MTM_DD_PCT = 0.12;
export const AN_BINH_COOLDOWN_MS = 72 * 60 * 60 * 1000; // 72h recovery cooldown
export const FUNDING_INTERVAL_MS = 8 * 60 * 60 * 1000;

export const VIP0_FEES = Object.freeze({
  binance: Object.freeze({ spotMaker: 0.001, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.0005 }),
  okx: Object.freeze({ spotMaker: 0.0008, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.0005 }),
  bybit: Object.freeze({ spotMaker: 0.001, spotTaker: 0.001, perpMaker: 0.0002, perpTaker: 0.00055 }),
});

export function getVip0Fees(exchange) {
  return VIP0_FEES[String(exchange || 'binance').toLowerCase()] || VIP0_FEES.binance;
}

/**
 * Returns the next exact 00:00 / 08:00 / 16:00 UTC settlement timestamp strictly after `nowMs`.
 */
export function getNextFundingSettlementMs(nowMs = Date.now()) {
  return (Math.floor(nowMs / FUNDING_INTERVAL_MS) + 1) * FUNDING_INTERVAL_MS;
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
 *
 * Deadlock-free `AN_BINH` lifecycle:
 *   - When daily loss >= maxDailyLossPct OR MTM DD >= maxMtmDdPct -> triggers `AN_BINH` (`flattenAll: true`)
 *     and stamps `anBinhUntilMs = nowMs + AN_BINH_COOLDOWN_MS`.
 *   - While `nowMs < anBinhUntilMs`, remains in `AN_BINH` (no new entries).
 *   - Once `nowMs >= anBinhUntilMs`, signals `rebasePeak: true` and resumes in `PHONG_NGU` (0.5x sizing)
 *     so the system recovers safely instead of bricking permanently.
 */
export function computeCexWarPosture({
  equityUsd = 10_000,
  peakEquityUsd = 10_000,
  equityAtUtcMidnight = 10_000,
  anBinhUntilMs = 0,
  nowMs = Date.now(),
  maxDailyLossPct = DEFAULT_MAX_DAILY_LOSS_PCT,
  maxMtmDdPct = DEFAULT_MAX_MTM_DD_PCT,
} = {}) {
  const rawEq = Number(equityUsd);
  const eq = Number.isFinite(rawEq) ? Math.max(1, rawEq) : 10_000;
  const rawPeak = Number(peakEquityUsd);
  const peak = Number.isFinite(rawPeak) ? Math.max(eq, rawPeak) : eq;
  const rawMid = Number(equityAtUtcMidnight);
  const midnightEq = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : eq;

  const dailyDeltaUsd = eq - midnightEq;
  const dailyLossPct = dailyDeltaUsd < 0 ? Math.abs(dailyDeltaUsd) / midnightEq : 0;
  const mtmDdPct = peak > 0 ? Math.max(0, (peak - eq) / peak) : 0;

  // 1. Existing AN_BINH cooldown active
  if (anBinhUntilMs > 0 && nowMs < anBinhUntilMs) {
    return {
      mode: 'AN_BINH',
      killSwitchTriggered: true,
      flattenAll: true,
      allowNewEntries: false,
      sizeMultiplier: 0,
      rebasePeak: false,
      anBinhUntilMs,
      dailyLossPct,
      mtmDdPct,
      rationale: `AN_BINH cooldown active (${Math.ceil((anBinhUntilMs - nowMs) / 3600_000)}h left) -> cash only`,
    };
  }

  // 2. Cooldown just expired -> rebase peak to current equity & resume cautiously in PHONG_NGU (0.5x)
  if (anBinhUntilMs > 0 && nowMs >= anBinhUntilMs) {
    return {
      mode: 'PHONG_NGU',
      killSwitchTriggered: false,
      flattenAll: false,
      allowNewEntries: true,
      sizeMultiplier: 0.5,
      rebasePeak: true,
      anBinhUntilMs: 0,
      dailyLossPct,
      mtmDdPct: 0,
      rationale: `AN_BINH 72h cooldown complete -> rebased peak to $${eq.toFixed(0)}, resuming 0.5x PHONG_NGU`,
    };
  }

  // 3. Fresh Kill-Switch breach -> enter AN_BINH for 72h
  if (dailyLossPct >= maxDailyLossPct || mtmDdPct >= maxMtmDdPct) {
    const nextUntil = nowMs + AN_BINH_COOLDOWN_MS;
    return {
      mode: 'AN_BINH',
      killSwitchTriggered: true,
      flattenAll: true,
      allowNewEntries: false,
      sizeMultiplier: 0,
      rebasePeak: false,
      anBinhUntilMs: nextUntil,
      dailyLossPct,
      mtmDdPct,
      rationale: `KILL-SWITCH: daily=-${(dailyLossPct * 100).toFixed(2)}% or MTM DD=${(mtmDdPct * 100).toFixed(2)}% -> flatten all & 72h AN_BINH`,
    };
  }

  // 4. Defensive posture (half-threshold breach)
  if (dailyLossPct >= maxDailyLossPct * 0.5 || mtmDdPct >= maxMtmDdPct * 0.5) {
    return {
      mode: 'PHONG_NGU',
      killSwitchTriggered: false,
      flattenAll: false,
      allowNewEntries: true,
      sizeMultiplier: 0.5,
      rebasePeak: false,
      anBinhUntilMs: 0,
      dailyLossPct,
      mtmDdPct,
      rationale: `Defensive: daily=-${(dailyLossPct * 100).toFixed(2)}% MTM DD=${(mtmDdPct * 100).toFixed(2)}% -> 0.5x sizing`,
    };
  }

  // 5. Press advantage
  if (dailyDeltaUsd >= midnightEq * 0.015 && mtmDdPct < 0.02) {
    return {
      mode: 'TONG_CONG',
      killSwitchTriggered: false,
      flattenAll: false,
      allowNewEntries: true,
      sizeMultiplier: 1.25,
      rebasePeak: false,
      anBinhUntilMs: 0,
      dailyLossPct,
      mtmDdPct,
      rationale: `Press advantage: daily=+$${dailyDeltaUsd.toFixed(2)} & DD<2% -> 1.25x sizing`,
    };
  }

  return {
    mode: 'CHINH_CHIEN',
    killSwitchTriggered: false,
    flattenAll: false,
    allowNewEntries: true,
    sizeMultiplier: 1.0,
    rebasePeak: false,
    anBinhUntilMs: 0,
    dailyLossPct,
    mtmDdPct,
    rationale: `Standard engagement: daily=${dailyDeltaUsd >= 0 ? '+' : ''}$${dailyDeltaUsd.toFixed(2)} MTM DD=${(mtmDdPct * 100).toFixed(2)}%`,
  };
}
