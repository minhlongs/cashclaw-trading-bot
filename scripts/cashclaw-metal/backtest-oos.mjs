#!/usr/bin/env node
/**
 * backtest-oos.mjs — Honest Walk-Forward Out-of-Sample Backtest (2022–2026, BTC/ETH/SOL).
 *
 * Implements ALL Kongming P0 + P1 + P2 audit requirements:
 *   1. Intrabar Stop-Loss (`bar.low` for long, `bar.high` for short) with gap slippage
 *   2. Real Historical Binance Funding Rates (`fapi/v1/fundingRate`) + Spot vs Perp Klines (real basis!)
 *   3. Chính Binh 2-Leg Delta-Neutral Funding Carry (3-period persistence, 00/08/16 UTC settlement, VIP-0 fees)
 *   4. Kỳ Binh Perp 2-Way (Long + Short, Perp VIP-0 5bps taker, ATR 2.8x intrabar SL + 4H-close Donchian exit)
 *   5. Combined 70/30 Portfolio (70% Chính Binh + 30% Kỳ Binh across BTC/ETH/SOL)
 *   6. Reports Net CAGR, Net Sharpe, Excess Sharpe (vs 4.5% T-bills), Max MTM DD, Calmar, PF, Time-in-Market %
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  computeCexWarPosture,
  computeSlippageBps,
  computeHonestFillPrice,
  DEFAULT_MAX_MTM_DD_PCT,
} from './binh-phap/cex-war-posture.mjs';
import {
  classifyCexTerrain,
  evaluateCexFiveSpies,
  computeRealizedVolAnnualPct,
} from './binh-phap/cex-terrain-spies.mjs';
import {
  evaluateChinhCarry2Leg,
  evaluateKyPerp2Way4h,
} from './binh-phap/cex-ky-chinh-strategies.mjs';

const __filename = fileURLToPath(import.meta.url);
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
const RISK_FREE_ANNUAL = 0.045; // 4.5% T-bills hurdle

async function fetchPaginatedJson(urlBuilder, startMs, endMs, cacheFile, stepMs, tsExtractor) {
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (Array.isArray(cached) && cached.length > 200) return cached;
    } catch { /* refetch */ }
  }
  const out = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const res = await fetch(urlBuilder(cursor, endMs), { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${urlBuilder(cursor, endMs)}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...rows);
    const lastTs = tsExtractor(rows[rows.length - 1]);
    if (!(lastTs > cursor)) break;
    cursor = lastTs + stepMs;
    if (rows.length < 1000) break;
  }
  if (cacheFile && out.length > 0) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cacheFile, JSON.stringify(out), { mode: 0o600 });
    } catch { /* ignore */ }
  }
  return out;
}

export async function fetchBinanceSpot4h(symbol, startMs, endMs, cacheDir) {
  const safeSym = symbol.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const cf = cacheDir ? path.join(cacheDir, `${safeSym}-spot-4h-${Math.floor(startMs / 86400000)}-${Math.floor(endMs / 86400000)}.json`) : '';
  const raw = await fetchPaginatedJson(
    (s, e) => `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(safeSym)}&interval=4h&startTime=${s}&endTime=${e}&limit=1000`,
    startMs,
    endMs,
    cf,
    FOUR_HOURS_MS,
    (r) => Number(r[0]),
  );
  return raw.map((r) => ({
    openTime: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
  }));
}

export async function fetchBinancePerp4h(symbol, startMs, endMs, cacheDir) {
  const safeSym = symbol.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const cf = cacheDir ? path.join(cacheDir, `${safeSym}-perp-4h-${Math.floor(startMs / 86400000)}-${Math.floor(endMs / 86400000)}.json`) : '';
  const raw = await fetchPaginatedJson(
    (s, e) => `https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(safeSym)}&interval=4h&startTime=${s}&endTime=${e}&limit=1000`,
    startMs,
    endMs,
    cf,
    FOUR_HOURS_MS,
    (r) => Number(r[0]),
  );
  return raw.map((r) => ({
    openTime: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
  }));
}

export async function fetchBinanceFundingHistory(symbol, startMs, endMs, cacheDir) {
  const safeSym = symbol.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const cf = cacheDir ? path.join(cacheDir, `${safeSym}-funding-${Math.floor(startMs / 86400000)}-${Math.floor(endMs / 86400000)}.json`) : '';
  const raw = await fetchPaginatedJson(
    (s, e) => `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${encodeURIComponent(safeSym)}&startTime=${s}&endTime=${e}&limit=1000`,
    startMs,
    endMs,
    cf,
    1,
    (r) => Number(r.fundingTime),
  );
  return raw.map((r) => ({
    fundingTime: Math.round(Number(r.fundingTime) / 1000) * 1000,
    fundingRate: Number(r.fundingRate),
  }));
}

export function summarizeEquitySeries({ name, equityCurve, trades = [], totalFees = 0, barsInMarket = 0, initialCapital = 10_000 }) {
  const finalEquity = equityCurve[equityCurve.length - 1] ?? initialCapital;
  const netReturnPct = ((finalEquity - initialCapital) / initialCapital) * 100;
  let peak = initialCapital;
  let maxDdPct = 0;
  const barRets = [];
  for (let i = 0; i < equityCurve.length; i += 1) {
    const eq = equityCurve[i];
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
    if (i > 0 && equityCurve[i - 1] > 0) {
      barRets.push((eq - equityCurve[i - 1]) / equityCurve[i - 1]);
    }
  }
  const meanRet = barRets.length > 0 ? barRets.reduce((a, b) => a + b, 0) / barRets.length : 0;
  const rfPerBar = RISK_FREE_ANNUAL / 2190;
  const variance = barRets.length > 1 ? barRets.reduce((a, b) => a + (b - meanRet) ** 2, 0) / (barRets.length - 1) : 0;
  const stdRet = Math.sqrt(variance);
  const netSharpe = stdRet > 1e-12 ? (meanRet / stdRet) * Math.sqrt(2190) : 0;
  const excessSharpe = stdRet > 1e-12 ? ((meanRet - rfPerBar) / stdRet) * Math.sqrt(2190) : 0;

  const years = Math.max(0.25, equityCurve.length / 2190);
  const cagrPct = (Math.pow(Math.max(0.01, finalEquity / initialCapital), 1 / years) - 1) * 100;
  const calmar = maxDdPct > 0.01 ? cagrPct / maxDdPct : 0;

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((a, b) => a + b.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const timeInMktPct = equityCurve.length > 0 ? (barsInMarket / equityCurve.length) * 100 : 0;

  return {
    name,
    bars: equityCurve.length,
    trades: trades.length,
    winRatePct: trades.length > 0 ? Math.round((wins.length / trades.length) * 1000) / 10 : 0,
    netRetPct: Math.round(netReturnPct * 100) / 100,
    cagrPct: Math.round(cagrPct * 100) / 100,
    netSharpe: Math.round(netSharpe * 100) / 100,
    excessSharpe: Math.round(excessSharpe * 100) / 100,
    maxDdPct: Math.round(maxDdPct * 100) / 100,
    calmar: Math.round(calmar * 100) / 100,
    pf: Math.round(profitFactor * 100) / 100,
    inMktPct: Math.round(timeInMktPct * 10) / 10,
    feesUsd: Math.round(totalFees * 100) / 100,
  };
}

/**
 * Run Chính Binh Historical 2-Leg Delta-Neutral Carry Backtest (real spot/perp basis + real 8h funding).
 */
export function runChinhCarryBacktest({
  spotCandles,
  perpCandles,
  fundingEvents,
  name = 'ChinhBinh-2Leg',
  initialCapital = 10_000,
  exchange = 'binance',
  carryHurdleBps = 1500,
}) {
  const perpMap = new Map(perpCandles.map((c) => [c.openTime, c]));
  const fundMap = new Map();
  for (const f of fundingEvents) {
    // Align funding settlement to its 4h bar openTime (00/08/16 UTC)
    const bucket = Math.floor(f.fundingTime / FOUR_HOURS_MS) * FOUR_HOURS_MS;
    fundMap.set(bucket, f.fundingRate);
  }

  let cash = initialCapital;
  let peakEquity = initialCapital;
  let equityAtMidnight = initialCapital;
  let anBinhUntilMs = 0;
  let lastDayKey = '';
  let position = null;
  let totalFees = 0;
  let barsInMarket = 0;
  const recentCarryBps = [];
  let lastFundingRate = 0.0001;
  const trades = [];
  const equityCurve = [];

  for (let i = 25; i < spotCandles.length; i += 1) {
    const bar = spotCandles[i];
    const perpBar = perpMap.get(bar.openTime);
    if (!perpBar) continue;
    const dayKey = new Date(bar.openTime).toISOString().slice(0, 10);
    if (dayKey !== lastDayKey) {
      equityAtMidnight = cash + (position ? position.qty * bar.close + position.marginUsd + (position.perpEntry - perpBar.close) * position.qty : 0);
      lastDayKey = dayKey;
    }

    const fundingAtBar = fundMap.get(bar.openTime);
    if (fundingAtBar !== undefined) {
      lastFundingRate = fundingAtBar;
      recentCarryBps.push(fundingAtBar * 3 * 365 * 10_000);
      if (recentCarryBps.length > 6) recentCarryBps.shift();
    }
    const annualCarryBps = lastFundingRate * 3 * 365 * 10_000;

    const spotVal = position ? position.qty * bar.close : 0;
    const perpEq = position ? position.marginUsd + (position.perpEntry - perpBar.close) * position.qty : 0;
    const equity = cash + spotVal + perpEq;
    if (equity > peakEquity) peakEquity = equity;

    const wp = computeCexWarPosture({
      equityUsd: equity,
      peakEquityUsd: peakEquity,
      equityAtUtcMidnight: equityAtMidnight,
      anBinhUntilMs,
      nowMs: bar.openTime,
      maxMtmDdPct: DEFAULT_MAX_MTM_DD_PCT,
    });
    if (wp.rebasePeak) peakEquity = equity;
    anBinhUntilMs = wp.anBinhUntilMs;

    const window = spotCandles.slice(Math.max(0, i - 30), i + 1);
    const realVol = computeRealizedVolAnnualPct(window, 20);
    const slipBps = computeSlippageBps(2, realVol);
    const terrain = classifyCexTerrain({ candles4h: window, spreadBps: 2, annualCarryBps, carryHurdleBps });

    const sig = evaluateChinhCarry2Leg({
      cfg: { capitalAllocated: equity, carryHurdleBps, exitCarryBps: 300, maxAllocFrac: 0.80 },
      ticker: {
        venue: exchange,
        last: bar.close,
        bid: bar.close * 0.9999,
        ask: bar.close * 1.0001,
        perpLast: perpBar.close,
        perpBid: perpBar.close * 0.9999,
        perpAsk: perpBar.close * 1.0001,
        fundingRate8h: lastFundingRate,
        annualCarryBps,
      },
      recentCarryBps,
      terrain,
      warPosture: wp,
      position,
      equityUsd: equity,
      nowMs: bar.openTime + FOUR_HOURS_MS,
    });

    if (sig?.action === 'open_2leg' && !position) {
      const spotFill = computeHonestFillPrice({ side: 'buy', last: bar.close, slippageBps: slipBps });
      const perpFill = computeHonestFillPrice({ side: 'sell', last: perpBar.close, slippageBps: slipBps });
      const entryFee = sig.qty * spotFill * sig.spotFeeRate + sig.qty * perpFill * sig.perpFeeRate;
      const totalRequired = sig.qty * spotFill + sig.marginUsd + entryFee;
      if (cash >= totalRequired) {
        cash -= totalRequired;
        totalFees += entryFee;
        position = {
          mode: '2leg',
          qty: sig.qty,
          spotEntry: spotFill,
          perpEntry: perpFill,
          marginUsd: sig.marginUsd,
          entryFee,
          nextFundingMs: sig.nextFundingMs,
          accruedFundingUsd: 0,
        };
      }
    } else if (sig?.action === 'accrue_funding' && position) {
      cash += sig.paymentUsd;
      position.accruedFundingUsd += sig.paymentUsd;
      position.nextFundingMs = sig.nextFundingMs;
    } else if (sig?.action === 'close_2leg' && position) {
      const spotExit = computeHonestFillPrice({ side: 'sell', last: bar.close, slippageBps: slipBps });
      const perpExit = computeHonestFillPrice({ side: 'buy', last: perpBar.close, slippageBps: slipBps });
      const exitFee = position.qty * spotExit * sig.spotFeeRate + position.qty * perpExit * sig.perpFeeRate;
      const spotProceeds = position.qty * spotExit;
      const perpReturn = position.marginUsd + (position.perpEntry - perpExit) * position.qty;
      const fullPnl = (spotExit - position.spotEntry) * position.qty + (position.perpEntry - perpExit) * position.qty + position.accruedFundingUsd - position.entryFee - exitFee;
      cash += spotProceeds + perpReturn - exitFee;
      totalFees += exitFee;
      trades.push({ pnl: fullPnl, reason: sig.reason });
      position = null;
    }

    if (position) barsInMarket += 1;
    const eqEnd = cash + (position ? position.qty * bar.close + position.marginUsd + (position.perpEntry - perpBar.close) * position.qty : 0);
    equityCurve.push(eqEnd);
  }

  return {
    summary: summarizeEquitySeries({ name, equityCurve, trades, totalFees, barsInMarket, initialCapital }),
    equityCurve,
  };
}

/**
 * Run Kỳ Binh Perp 2-Way (Long + Short) Backtest with HONEST Intrabar SL (`bar.low`/`bar.high`).
 */
export function runKyPerp2WayBacktest({
  perpCandles,
  fundingEvents = [],
  name = 'KyBinh-Perp-2Way',
  initialCapital = 10_000,
  exchange = 'binance',
  useMakerFee = false,
}) {
  const fundMap = new Map();
  for (const f of fundingEvents) {
    const bucket = Math.floor(f.fundingTime / FOUR_HOURS_MS) * FOUR_HOURS_MS;
    fundMap.set(bucket, f.fundingRate);
  }

  let cash = initialCapital;
  let peakEquity = initialCapital;
  let equityAtMidnight = initialCapital;
  let anBinhUntilMs = 0;
  let lastDayKey = '';
  let position = null;
  let lastSlAtMs = 0;
  let totalFees = 0;
  let barsInMarket = 0;
  let lastFundingRate = 0.0001;
  const trades = [];
  const equityCurve = [];

  for (let i = 250; i < perpCandles.length; i += 1) {
    const bar = perpCandles[i];
    const window = perpCandles.slice(Math.max(0, i - 250), i + 1);
    const px = bar.close;

    const fundingAtBar = fundMap.get(bar.openTime);
    if (fundingAtBar !== undefined) {
      lastFundingRate = fundingAtBar;
      // Apply real 8h funding to open Perp position (long pays positive funding, short receives positive funding)
      if (position) {
        const pay = position.qty * px * fundingAtBar * (position.side === 'short' ? 1 : -1);
        cash += pay;
        position.fundingPnl = (position.fundingPnl || 0) + pay;
      }
    }
    const annualCarryBps = lastFundingRate * 3 * 365 * 10_000;

    const openMtm = position
      ? (position.side === 'long' ? (px - position.avgEntry) : (position.avgEntry - px)) * position.qty
      : 0;
    const equity = cash + openMtm;
    const dayKey = new Date(bar.openTime).toISOString().slice(0, 10);
    if (dayKey !== lastDayKey) {
      equityAtMidnight = equity;
      lastDayKey = dayKey;
    }
    if (equity > peakEquity) peakEquity = equity;

    const wp = computeCexWarPosture({
      equityUsd: equity,
      peakEquityUsd: peakEquity,
      equityAtUtcMidnight: equityAtMidnight,
      anBinhUntilMs,
      nowMs: bar.openTime,
      maxMtmDdPct: DEFAULT_MAX_MTM_DD_PCT,
    });
    if (wp.rebasePeak) peakEquity = equity;
    anBinhUntilMs = wp.anBinhUntilMs;

    const realVol = computeRealizedVolAnnualPct(window, 20);
    const slipBps = computeSlippageBps(2, realVol);
    const terrain = classifyCexTerrain({ candles4h: window, spreadBps: 2, annualCarryBps });
    const dir = terrain.breakoutDir || position?.side || 'long';
    const fiveSpies = evaluateCexFiveSpies({
      candles4h: window,
      direction: dir,
      lastPrice: px,
      annualCarryBps,
      crossVenueMid: null,
      qwenRegime: 'ranging',
    });

    const sig = evaluateKyPerp2Way4h({
      cfg: { capitalAllocated: equity, minSpyScore: 1 },
      ticker: { venue: exchange, last: px, perpLast: px, barOpen: bar.open, annualCarryBps },
      candles4h: window,
      terrain,
      fiveSpies,
      warPosture: wp,
      position,
      lastSlAtMs,
      equityUsd: equity,
      nowMs: bar.openTime,
      onClosedBar: true,
      intrabarLow: bar.low,
      intrabarHigh: bar.high,
      useMakerFee,
    });

    if (sig?.action === 'open_perp' && !position) {
      const fill = computeHonestFillPrice({ side: sig.side === 'long' ? 'buy' : 'sell', last: px, slippageBps: slipBps });
      const notional = Math.min(sig.qty * fill, equity * 0.50);
      const fee = notional * sig.feeRate;
      if (notional >= 100 && cash > fee) {
        cash -= fee;
        totalFees += fee;
        position = {
          mode: 'perp',
          side: sig.side,
          qty: notional / fill,
          avgEntry: fill,
          entryFee: fee,
          fundingPnl: 0,
          stopPrice: sig.stopPrice,
          extremePrice: fill,
        };
      }
    } else if (sig?.action === 'close_perp' && position) {
      const refPx = sig.exitPriceOverride != null ? sig.exitPriceOverride : px;
      const fill = computeHonestFillPrice({ side: position.side === 'long' ? 'sell' : 'buy', last: refPx, slippageBps: slipBps });
      const exitFee = position.qty * fill * sig.feeRate;
      const pricePnl = (position.side === 'long' ? (fill - position.avgEntry) : (position.avgEntry - fill)) * position.qty;
      const netPnl = pricePnl + (position.fundingPnl || 0) - exitFee - position.entryFee;
      cash += pricePnl - exitFee;
      totalFees += exitFee;
      trades.push({ pnl: netPnl, side: position.side, reason: sig.reason });
      if (sig.isStopLoss) lastSlAtMs = bar.openTime;
      position = null;
    } else if (sig?.action === 'update_trail' && position) {
      position.extremePrice = sig.extremePrice;
      position.stopPrice = sig.stopPrice;
    }

    if (position) barsInMarket += 1;
    const eqEnd = cash + (position ? (position.side === 'long' ? (px - position.avgEntry) : (position.avgEntry - px)) * position.qty : 0);
    equityCurve.push(eqEnd);
  }

  return {
    summary: summarizeEquitySeries({ name, equityCurve, trades, totalFees, barsInMarket, initialCapital }),
    equityCurve,
  };
}

/**
 * Combine multiple equal-length normalized equity curves with given weights (e.g., 70% Chinh + 30% Ky).
 */
export function combinePortfolioCurves(curves, weights, name, initialCapital = 10_000) {
  const minLen = Math.min(...curves.map((c) => c.length));
  if (minLen <= 0) return summarizeEquitySeries({ name, equityCurve: [initialCapital], initialCapital });
  const combined = [];
  for (let i = 0; i < minLen; i += 1) {
    let eq = 0;
    for (let j = 0; j < curves.length; j += 1) {
      const c = curves[j];
      const offset = c.length - minLen;
      eq += (c[offset + i] / c[offset]) * initialCapital * weights[j];
    }
    combined.push(eq);
  }
  return summarizeEquitySeries({ name, equityCurve: combined, initialCapital });
}

function isMainEntry(argv1, selfFile) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfFile);
  } catch {
    return path.resolve(argv1) === path.resolve(selfFile);
  }
}

if (isMainEntry(process.argv[1], __filename)) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const symsArg = args.find((a) => a.startsWith('--symbols='))?.split('=')[1] || 'BTCUSDT,ETHUSDT,SOLUSDT';
  const symbols = symsArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const cacheDir = path.join(os.homedir(), '.local', 'share', 'cashclaw-metal', 'state', 'klines-cache');
  const startMs = Date.UTC(2022, 0, 1);
  const endMs = Date.now();
  const splitMs = Date.UTC(2025, 0, 1);

  (async () => {
    const rows = [];
    const chinhFullCurves = [];
    const kyFullCurves = [];
    const chinhOosCurves = [];
    const kyOosCurves = [];

    for (const sym of symbols) {
      const [spot, perp, fund] = await Promise.all([
        fetchBinanceSpot4h(sym, startMs, endMs, cacheDir),
        fetchBinancePerp4h(sym, startMs, endMs, cacheDir),
        fetchBinanceFundingHistory(sym, startMs, endMs, cacheDir),
      ]);

      const chinhFull = runChinhCarryBacktest({ spotCandles: spot, perpCandles: perp, fundingEvents: fund, name: `${sym} Chinh-2Leg (Full)` });
      const kyFull = runKyPerp2WayBacktest({ perpCandles: perp, fundingEvents: fund, name: `${sym} Ky-Perp2Way (Full)` });

      const spotOos = spot.filter((c) => c.openTime >= splitMs);
      const perpOos = perp.filter((c) => c.openTime >= splitMs);
      const fundOos = fund.filter((f) => f.fundingTime >= splitMs);
      const chinhOos = runChinhCarryBacktest({ spotCandles: spotOos, perpCandles: perpOos, fundingEvents: fundOos, name: `${sym} Chinh-2Leg (OOS 25-26)` });
      const kyOos = runKyPerp2WayBacktest({ perpCandles: perpOos, fundingEvents: fundOos, name: `${sym} Ky-Perp2Way (OOS 25-26)` });

      rows.push(chinhFull.summary, kyFull.summary, chinhOos.summary, kyOos.summary);
      chinhFullCurves.push(chinhFull.equityCurve);
      kyFullCurves.push(kyFull.equityCurve);
      chinhOosCurves.push(chinhOos.equityCurve);
      kyOosCurves.push(kyOos.equityCurve);
    }

    const n = symbols.length;
    const w7030 = [...Array(n).fill(0.70 / n), ...Array(n).fill(0.30 / n)];
    const w5050 = [...Array(n).fill(0.50 / n), ...Array(n).fill(0.50 / n)];
    const port7030Full = combinePortfolioCurves([...chinhFullCurves, ...kyFullCurves], w7030, 'PORTFOLIO 70/30 (Full 22-26)');
    const port7030Oos = combinePortfolioCurves([...chinhOosCurves, ...kyOosCurves], w7030, 'PORTFOLIO 70/30 (OOS 25-26)');
    const port5050Full = combinePortfolioCurves([...chinhFullCurves, ...kyFullCurves], w5050, 'PORTFOLIO 50/50 (Full 22-26)');
    const port5050Oos = combinePortfolioCurves([...chinhOosCurves, ...kyOosCurves], w5050, 'PORTFOLIO 50/50 (OOS 25-26)');
    rows.push(port7030Full, port7030Oos, port5050Full, port5050Oos);

    if (asJson) {
      console.log(JSON.stringify({ symbols, results: rows }, null, 2));
    } else {
      console.log(`\n=== Binh Phap CEX v2 Honest Walk-Forward OOS Backtest (${symbols.join(', ')}, 2022-2026, Intrabar SL + Real Funding + Real Basis + VIP-0) ===`);
      console.table(rows);
    }
  })().catch((err) => {
    console.error(`[backtest-oos] failed: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
