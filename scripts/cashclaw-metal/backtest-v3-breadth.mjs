#!/usr/bin/env node
/**
 * backtest-v3-breadth.mjs — Binh Pháp CEX v3 Structural Lever Verification (2022–2026, 12-Coin Universe).
 *
 * Tests all 4 Kongming structural levers WITHOUT curve-fitting OOS parameters:
 *   1. Cross-Sectional Breadth: 12 liquid USDT-M Perps (BTC, ETH, SOL, BNB, XRP, DOGE, AVAX, LINK, SUI, NEAR, LTC, ADA)
 *   2. Honest Maker Limit-Chase (2bps perp maker ONLY when next bar touches limitPx; missed fills modeled!)
 *      + Trailing 30d Portfolio Volatility Targeting (targetVol = 10%/yr, max 2.0x gross cap)
 *   3. Chính Binh 12-Coin Spot-Perp Carry + Cross-Exchange Perp-Perp Funding Arb (Binance vs OKX)
 *   4. Honest Evaluation Contract: Pure Excess Sharpe (vs 4.5% T-bills, ZERO T-bill wrapper) + Deployed Utilization %
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  fetchBinanceSpot4h,
  fetchBinancePerp4h,
  fetchBinanceFundingHistory,
  runChinhCarryBacktest,
  runKyPerp2WayBacktest,
  summarizeEquitySeries,
} from './backtest-oos.mjs';
import {
  computeCexWarPosture,
  computeSlippageBps,
  computeHonestFillPrice,
  getVip0Fees,
  DEFAULT_MAX_MTM_DD_PCT,
} from './binh-phap/cex-war-posture.mjs';
import {
  classifyCexTerrain,
  evaluateCexFiveSpies,
  computeRealizedVolAnnualPct,
} from './binh-phap/cex-terrain-spies.mjs';
import { evaluateKyPerp2Way4h } from './binh-phap/cex-ky-chinh-strategies.mjs';

const __filename = fileURLToPath(import.meta.url);
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

export const UNIVERSE_12 = Object.freeze([
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'SUIUSDT',
  'NEARUSDT',
  'LTCUSDT',
  'ADAUSDT',
]);

/**
 * Fetch OKX historical 8h funding rates (paginated backward via `after`) for Cross-Exchange Perp-Perp Arb.
 */
export async function fetchOkxFundingHistory(binanceSymbol, startMs, endMs, cacheDir) {
  const base = binanceSymbol.replace(/USDT$/i, '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  if (!base) return [];
  const instId = `${base}-USDT-SWAP`;
  const cf = cacheDir ? path.join(cacheDir, `${base}-okx-funding-${Math.floor(startMs / 86400000)}-${Math.floor(endMs / 86400000)}.json`) : '';
  if (cf && fs.existsSync(cf)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cf, 'utf8'));
      if (Array.isArray(cached) && cached.length > 50) return cached;
    } catch { /* refetch */ }
  }
  const out = [];
  let after = endMs;
  let failed = false;
  for (let page = 0; page < 25; page += 1) {
    const url = `https://www.okx.com/api/v5/public/funding-rate-history?instId=${encodeURIComponent(instId)}&after=${after}&limit=100`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      failed = true;
      break;
    }
    const j = await res.json();
    if (j?.code && String(j.code) !== '0') {
      failed = true;
      break;
    }
    const rows = Array.isArray(j?.data) ? j.data : [];
    if (rows.length === 0) break;
    let oldest = Number.POSITIVE_INFINITY;
    for (const r of rows) {
      const rawTs = Number(r.fundingTime);
      const rate = Number(r.fundingRate);
      if (!Number.isFinite(rawTs) || !Number.isFinite(rate)) continue;
      if (rawTs < oldest) oldest = rawTs;
      const ts = Math.round(rawTs / 1000) * 1000;
      if (ts >= startMs && ts <= endMs) {
        out.push({ fundingTime: ts, fundingRate: rate });
      }
    }
    if (!Number.isFinite(oldest) || !(oldest < after) || oldest <= startMs) break;
    after = oldest;
  }
  out.sort((a, b) => a.fundingTime - b.fundingTime);
  if (!failed && cf && out.length > 0) {
    try {
      fs.mkdirSync(path.dirname(cf), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cf, JSON.stringify(out), { mode: 0o600 });
    } catch { /* ignore */ }
  }
  return out;
}

/**
 * Honest Maker Limit-Chase Kỳ Binh Backtest:
 *   - Signal at bar[i].close places a passive post-only limit 2 bps inside the book.
 *   - On bar[i+1]: fills at `limitPx` with Perp Maker 2bps (0 slippage) ONLY IF next bar trades strictly through `limitPx`
 *     (`bar.low < limitPx` for long, `bar.high > limitPx` for short). Otherwise MISSED FILL (adverse selection!).
 *   - Immediate bar-close and intrabar stop-loss exits always pay Taker 5bps + slippage.
 */
export function runKyMakerChaseBacktest({
  perpCandles,
  fundingEvents = [],
  name = 'KyBinh-MakerChase',
  initialCapital = 10_000,
  exchange = 'binance',
}) {
  const fees = getVip0Fees(exchange);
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
  let pendingLimit = null;
  let lastSlAtMs = 0;
  let totalFees = 0;
  let barsInMarket = 0;
  let signalsCount = 0;
  let filledCount = 0;
  let lastFundingRate = 0.0001;
  const trades = [];
  const equityCurve = [];
  const timestampedCurve = [];

  for (let i = 250; i < perpCandles.length; i += 1) {
    const bar = perpCandles[i];
    const window = perpCandles.slice(Math.max(0, i - 250), i + 1);
    const px = bar.close;

    // 1. Settle bar.openTime funding BEFORE intrabar passive limit fills (position was not open at openTime if filled intrabar)
    const fundingAtBar = fundMap.get(bar.openTime);
    if (fundingAtBar !== undefined) {
      lastFundingRate = fundingAtBar;
      if (position) {
        const pay = position.qty * px * fundingAtBar * (position.side === 'short' ? 1 : -1);
        cash += pay;
        position.fundingPnl = (position.fundingPnl || 0) + pay;
      }
    }
    const annualCarryBps = lastFundingRate * 3 * 365 * 10_000;

    // 2. Check pending passive limit order against current bar's intrabar range (ZERO free fills: must trade strictly through limitPx)
    let filledThisBar = false;
    if (pendingLimit && !position) {
      const touched = pendingLimit.side === 'long'
        ? bar.low < pendingLimit.limitPx
        : bar.high > pendingLimit.limitPx;
      if (touched) {
        const fill = pendingLimit.limitPx;
        const notional = Math.min(pendingLimit.qty * fill, cash * 0.50);
        const fee = notional * fees.perpMaker; // 2 bps maker
        if (notional >= 100 && cash > fee) {
          cash -= fee;
          totalFees += fee;
          filledCount += 1;
          filledThisBar = true;
          position = {
            mode: 'perp',
            side: pendingLimit.side,
            qty: notional / fill,
            avgEntry: fill,
            entryFee: fee,
            fundingPnl: 0,
            stopPrice: pendingLimit.stopPrice,
            extremePrice: fill,
          };
        }
      }
      pendingLimit = null; // 1-bar TTL: unfilled orders expire (no chasing stale breakouts)
    }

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
      useMakerFee: false,
    });

    if (sig?.action === 'open_perp' && !position) {
      signalsCount += 1;
      // Passive post-only limit 2 bps inside the book (must actually pull back to fill)
      const limitPx = sig.side === 'long' ? px * (1 - 0.0002) : px * (1 + 0.0002);
      pendingLimit = {
        side: sig.side,
        qty: sig.qty,
        limitPx,
        stopPrice: sig.stopPrice,
      };
    } else if (sig?.action === 'close_perp' && position) {
      const isHardStop = sig.exitPriceOverride != null;
      const refPx = isHardStop ? sig.exitPriceOverride : px;
      // Immediate bar-close/stop exits always pay honest taker fee + slippage (no unmodeled instant maker fill)
      const fill = computeHonestFillPrice({
        side: position.side === 'long' ? 'sell' : 'buy',
        last: refPx,
        slippageBps: slipBps,
      });
      const exitFee = position.qty * fill * fees.perpTaker;
      const pricePnl = (position.side === 'long' ? (fill - position.avgEntry) : (position.avgEntry - fill)) * position.qty;
      const netPnl = pricePnl + (position.fundingPnl || 0) - exitFee - position.entryFee;
      cash += pricePnl - exitFee;
      totalFees += exitFee;
      trades.push({ pnl: netPnl, side: position.side });
      if (sig.isStopLoss) lastSlAtMs = bar.openTime;
      position = null;
    } else if (sig?.action === 'update_trail' && position && !filledThisBar) {
      position.extremePrice = sig.extremePrice;
      position.stopPrice = sig.stopPrice;
    }

    if (position) barsInMarket += 1;
    const eqEnd = cash + (position ? (position.side === 'long' ? (px - position.avgEntry) : (position.avgEntry - px)) * position.qty : 0);
    equityCurve.push(eqEnd);
    timestampedCurve.push({ ts: bar.openTime, eq: eqEnd });
  }

  const summary = summarizeEquitySeries({ name, equityCurve, trades, totalFees, barsInMarket, initialCapital });
  summary.fillRatePct = signalsCount > 0 ? Math.round((filledCount / signalsCount) * 1000) / 10 : 0;
  return { summary, equityCurve, timestampedCurve };
}

/**
 * Cross-Exchange Perp-Perp Funding Arb (Binance vs OKX):
 *   - 2-leg Perp-Perp round-trip cost = 2x (5bps taker + 1bp slip) = 12 bps per open/close (24 bps RT).
 *   - Matches exact 8H settlement boundaries (00/08/16 UTC) rounded to nearest minute to avoid 4H/8H collisions.
 */
export function runCrossExchangePerpArb({
  binanceFunding,
  okxFunding,
  name = 'CrossEx-PerpPerp',
  initialCapital = 10_000,
  hurdleDiffBps = 1000,
}) {
  const EIGHT_HOURS_MS = 28_800_000;
  const roundMin = (t) => Math.round(Number(t) / 60_000) * 60_000;
  const okxMap = new Map();
  for (const f of okxFunding) {
    const k = roundMin(f.fundingTime);
    if (Number.isFinite(k) && k % EIGHT_HOURS_MS === 0 && Number.isFinite(f.fundingRate)) {
      okxMap.set(k, f.fundingRate);
    }
  }
  const seen = new Set();
  const aligned = [];
  for (const b of binanceFunding) {
    const key = roundMin(b.fundingTime);
    if (!Number.isFinite(key) || key % EIGHT_HOURS_MS !== 0 || seen.has(key) || !Number.isFinite(b.fundingRate)) continue;
    const oRate = okxMap.get(key);
    if (oRate !== undefined) {
      seen.add(key);
      aligned.push({ ts: key, bRate: b.fundingRate, oRate, diffBpsAnnual: (b.fundingRate - oRate) * 3 * 365 * 10_000 });
    }
  }
  aligned.sort((a, b) => a.ts - b.ts);

  let cash = initialCapital;
  let posDir = 0; // +1 = short Binance / long OKX; -1 = long Binance / short OKX
  let notional = 0;
  let totalFees = 0;
  let barsInMkt = 0;
  const trades = [];
  let tradePnl = 0;
  const eqCurve = [];
  const roundTripOneSideCost = 0.0012; // 2 venues x (5bps perp taker + 1bp slip) = 12 bps per open/close

  for (let i = 2; i < aligned.length; i += 1) {
    const cur = aligned[i];
    const avg3 = (aligned[i].diffBpsAnnual + aligned[i - 1].diffBpsAnnual + aligned[i - 2].diffBpsAnnual) / 3;

    if (posDir !== 0) {
      const payment = notional * (cur.bRate - cur.oRate) * posDir;
      cash += payment;
      tradePnl += payment;
      barsInMkt += 1;
      if (avg3 * posDir < 200) {
        const fee = notional * roundTripOneSideCost;
        cash -= fee;
        totalFees += fee;
        trades.push({ pnl: tradePnl - fee });
        posDir = 0;
        notional = 0;
        tradePnl = 0;
      }
    } else if (cash > 100 && Math.abs(avg3) >= hurdleDiffBps && Math.abs(cur.diffBpsAnnual) >= hurdleDiffBps * 0.8) {
      posDir = avg3 > 0 ? 1 : -1;
      notional = cash * 0.40; // 40% margin on each venue = 80% total capital deployed
      const fee = notional * roundTripOneSideCost;
      cash -= fee;
      totalFees += fee;
      tradePnl = -fee;
    }
    eqCurve.push(cash);
  }
  // Close any open position at end of window so exit fees are never hidden
  if (posDir !== 0 && notional > 0) {
    const fee = notional * roundTripOneSideCost;
    cash -= fee;
    totalFees += fee;
    trades.push({ pnl: tradePnl - fee });
    if (eqCurve.length > 0) eqCurve[eqCurve.length - 1] = cash;
  }
  const finalEq = eqCurve[eqCurve.length - 1] ?? initialCapital;
  const netRetPct = ((finalEq - initialCapital) / initialCapital) * 100;
  let peak = initialCapital;
  let maxDd = 0;
  const rets = [];
  for (let i = 0; i < eqCurve.length; i += 1) {
    if (eqCurve[i] > peak) peak = eqCurve[i];
    maxDd = Math.max(maxDd, peak > 0 ? ((peak - eqCurve[i]) / peak) * 100 : 0);
    if (i > 0 && eqCurve[i - 1] > 0) rets.push((eqCurve[i] - eqCurve[i - 1]) / eqCurve[i - 1]);
  }
  const mean = rets.length > 0 ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const std = rets.length > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)) : 0;
  const rfPerPeriod = 0.045 / 1095;
  const netSharpe = std > 1e-12 ? (mean / std) * Math.sqrt(1095) : 0;
  const excessSharpe = std > 1e-12 ? ((mean - rfPerPeriod) / std) * Math.sqrt(1095) : 0;
  const years = Math.max(0.25, eqCurve.length / 1095);
  const cagrPct = (Math.pow(Math.max(0.01, finalEq / initialCapital), 1 / years) - 1) * 100;
  return {
    name,
    periods8h: eqCurve.length,
    trades: trades.length,
    netRetPct: Math.round(netRetPct * 100) / 100,
    cagrPct: Math.round(cagrPct * 100) / 100,
    netSharpe: Math.round(netSharpe * 100) / 100,
    excessSharpe: Math.round(excessSharpe * 100) / 100,
    maxDdPct: Math.round(maxDd * 100) / 100,
    inMktPct: eqCurve.length > 0 ? Math.round((barsInMkt / eqCurve.length) * 1000) / 10 : 0,
    feesUsd: Math.round(totalFees * 100) / 100,
  };
}

/**
 * Combine equal-weight equity curves with dynamic-entry timestamp alignment (zero truncation of older history when newer coins like SUI list later)
 * and optional trailing 30d Volatility Targeting (`targetVolAnnual`).
 * Accepts either timestamped curves `Array<{ ts: number, eq: number }>` or plain numeric `number[]`.
 */
export function buildVolTargetedPortfolio(curves, { name, targetVolAnnual = null, maxLeverage = 2.0, initialCapital = 10_000 }) {
  const valid = curves.filter((c) => Array.isArray(c) && c.length > 200);
  if (valid.length === 0) return summarizeEquitySeries({ name, equityCurve: [initialCapital], initialCapital });

  const isTimestamped = typeof valid[0][0] === 'object' && valid[0][0] !== null && 'ts' in valid[0][0];
  const basketRets = [];
  let activeBars = 0;

  if (isTimestamped) {
    const maps = valid.map((c) => new Map(c.map((pt) => [pt.ts, pt.eq])));
    const tsSet = new Set();
    for (const c of valid) {
      for (const pt of c) tsSet.add(pt.ts);
    }
    const sortedTs = [...tsSet].sort((a, b) => a - b);
    for (let i = 1; i < sortedTs.length; i += 1) {
      const prevTs = sortedTs[i - 1];
      const curTs = sortedTs[i];
      let sumRet = 0;
      let activeCount = 0;
      for (const m of maps) {
        const prev = m.get(prevTs);
        const cur = m.get(curTs);
        if (Number.isFinite(prev) && Number.isFinite(cur) && prev > 0) {
          const r = (cur - prev) / prev;
          if (Number.isFinite(r)) {
            sumRet += r;
            activeCount += 1;
          }
        }
      }
      const avgRet = activeCount > 0 ? sumRet / activeCount : 0;
      if (Math.abs(avgRet) > 1e-12) activeBars += 1;
      basketRets.push(avgRet);
    }
  } else {
    const minLen = Math.min(...valid.map((c) => c.length));
    for (let i = 1; i < minLen; i += 1) {
      let sumRet = 0;
      for (const c of valid) {
        const off = c.length - minLen;
        const prev = c[off + i - 1];
        const cur = c[off + i];
        const r = Number.isFinite(prev) && Number.isFinite(cur) && prev > 0 ? (cur - prev) / prev : 0;
        sumRet += Number.isFinite(r) ? r : 0;
      }
      const avgRet = sumRet / valid.length;
      if (Math.abs(avgRet) > 1e-12) activeBars += 1;
      basketRets.push(avgRet);
    }
  }

  let eq = initialCapital;
  const eqCurve = [eq];
  for (let i = 0; i < basketRets.length; i += 1) {
    let lev = 1.0;
    if (targetVolAnnual && i >= 180) {
      const win = basketRets.slice(i - 180, i);
      const mean = win.reduce((a, b) => a + b, 0) / win.length;
      const variance = win.reduce((a, b) => a + (b - mean) ** 2, 0) / (win.length - 1);
      const annVol = Math.sqrt(variance) * Math.sqrt(2190);
      if (Number.isFinite(annVol) && annVol > 0.01) {
        lev = Math.min(maxLeverage, Math.max(0.25, targetVolAnnual / annVol));
      }
    }
    const stepRet = Number.isFinite(basketRets[i]) ? basketRets[i] * lev : 0;
    eq = Math.max(100, eq * (1 + stepRet));
    eqCurve.push(eq);
  }
  return summarizeEquitySeries({ name, equityCurve: eqCurve, barsInMarket: activeBars, initialCapital });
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
  const cacheDir = path.join(os.homedir(), '.local', 'share', 'cashclaw-metal', 'state', 'klines-cache');
  const startMs = Date.UTC(2022, 0, 1);
  const endMs = Date.now();
  const splitMs = Date.UTC(2025, 0, 1);

  (async () => {
    const kyTakerFull = [];
    const kyTakerOos = [];
    const kyMakerFull = [];
    const kyMakerOos = [];
    const chinhFull = [];
    const chinhOos = [];
    const crossExRows = [];
    const perCoinOos = [];

    for (const sym of UNIVERSE_12) {
      try {
        const [spot, perp, bFund, oFund] = await Promise.all([
          fetchBinanceSpot4h(sym, startMs, endMs, cacheDir),
          fetchBinancePerp4h(sym, startMs, endMs, cacheDir),
          fetchBinanceFundingHistory(sym, startMs, endMs, cacheDir),
          fetchOkxFundingHistory(sym, splitMs, endMs, cacheDir),
        ]);
        if (perp.length < 400) continue;

        const ktF = runKyPerp2WayBacktest({ perpCandles: perp, fundingEvents: bFund, name: `${sym} Ky-Taker` });
        const kmF = runKyMakerChaseBacktest({ perpCandles: perp, fundingEvents: bFund, name: `${sym} Ky-Maker` });
        const chF = runChinhCarryBacktest({ spotCandles: spot, perpCandles: perp, fundingEvents: bFund, name: `${sym} Chinh` });

        // Attach exact bar timestamps so late-listed coins (e.g. SUI May 2023) enter dynamically without truncating 2022–2023
        const toTs = (candles, curve, offset) =>
          curve.map((eq, idx) => ({ ts: candles[offset + idx]?.openTime ?? 0, eq })).filter((pt) => pt.ts > 0);
        const ktFullTs = toTs(perp, ktF.equityCurve, 250);
        const kmFullTs = kmF.timestampedCurve;
        const chOffset = Math.max(0, spot.length - chF.equityCurve.length);
        const chFullTs = toTs(spot, chF.equityCurve, chOffset);

        // Continuous OOS slice from Jan 1, 2025 00:00 UTC (zero 41.7-day warmup loss)
        const ktOosTs = ktFullTs.filter((pt) => pt.ts >= splitMs);
        const kmOosTs = kmFullTs.filter((pt) => pt.ts >= splitMs);
        const chOosTs = chFullTs.filter((pt) => pt.ts >= splitMs);

        const spotO = spot.filter((c) => c.openTime >= splitMs);
        const perpO = perp.filter((c) => c.openTime >= splitMs);
        const fundO = bFund.filter((f) => f.fundingTime >= splitMs);
        const ktO = runKyPerp2WayBacktest({ perpCandles: perpO, fundingEvents: fundO, name: `${sym} Ky-Taker-OOS` });
        const kmO = runKyMakerChaseBacktest({ perpCandles: perpO, fundingEvents: fundO, name: `${sym} Ky-Maker-OOS` });
        const chO = runChinhCarryBacktest({ spotCandles: spotO, perpCandles: perpO, fundingEvents: fundO, name: `${sym} Chinh-OOS` });

        kyTakerFull.push(ktFullTs);
        kyTakerOos.push(ktOosTs);
        kyMakerFull.push(kmFullTs);
        kyMakerOos.push(kmOosTs);
        chinhFull.push(chFullTs);
        chinhOos.push(chOosTs);

        perCoinOos.push({
          sym,
          kyTakerRet: ktO.summary.netRetPct,
          kyTakerSharpe: ktO.summary.netSharpe,
          kyMakerRet: kmO.summary.netRetPct,
          kyMakerSharpe: kmO.summary.netSharpe,
          makerFillPct: kmO.summary.fillRatePct,
          chinhOosRet: chO.summary.netRetPct,
          chinhOosTrd: chO.summary.trades,
        });

        if (oFund.length > 50) {
          const okxStart = new Date(oFund[0].fundingTime).toISOString().slice(0, 10);
          const okxEnd = new Date(oFund[oFund.length - 1].fundingTime).toISOString().slice(0, 10);
          const row = runCrossExchangePerpArb({ binanceFunding: fundO, okxFunding: oFund, name: `${sym} Bin-OKX` });
          row.window = `${okxStart}..${okxEnd}`;
          crossExRows.push(row);
        }
      } catch (err) {
        console.warn(`[v3] skipping ${sym}: ${err?.message || err}`);
      }
    }

    const portfolioRows = [
      buildVolTargetedPortfolio(kyTakerFull, { name: '12-Coin Ky Taker 1x (Full 22-26)' }),
      buildVolTargetedPortfolio(kyTakerOos, { name: '12-Coin Ky Taker 1x (OOS 25-26)' }),
      buildVolTargetedPortfolio(kyMakerFull, { name: '12-Coin Ky MakerChase 1x (Full 22-26)' }),
      buildVolTargetedPortfolio(kyMakerOos, { name: '12-Coin Ky MakerChase 1x (OOS 25-26)' }),
      buildVolTargetedPortfolio(kyMakerFull, { name: '12-Coin Ky MakerChase VolTgt10% (Full)', targetVolAnnual: 0.10, maxLeverage: 2.0 }),
      buildVolTargetedPortfolio(kyMakerOos, { name: '12-Coin Ky MakerChase VolTgt10% (OOS)', targetVolAnnual: 0.10, maxLeverage: 2.0 }),
      buildVolTargetedPortfolio(chinhFull, { name: '12-Coin Chinh Spot-Perp Carry (Full)' }),
      buildVolTargetedPortfolio(chinhOos, { name: '12-Coin Chinh Spot-Perp Carry (OOS)' }),
    ];

    if (asJson) {
      console.log(JSON.stringify({ perCoinOos, portfolioRows, crossExRows }, null, 2));
    } else {
      console.log('\n=== 1. PER-COIN OOS 2025-2026 BREAKDOWN (12 Liquid Perps, Locked v2 Params, ZERO OOS Tuning) ===');
      console.table(perCoinOos);
      console.log('\n=== 2. 12-COIN PORTFOLIO SUMMARY (Pure Strategy, ZERO T-Bill Wrapper) ===');
      console.table(portfolioRows);
      console.log('\n=== 3. CROSS-EXCHANGE PERP-PERP FUNDING ARB (Binance vs OKX, Actual OKX Retention Window) ===');
      console.table(crossExRows);
    }
  })().catch((err) => {
    console.error(`[backtest-v3] failed: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
