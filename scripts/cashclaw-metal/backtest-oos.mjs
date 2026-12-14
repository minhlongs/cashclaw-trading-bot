#!/usr/bin/env node
/**
 * backtest-oos.mjs — Walk-Forward Out-of-Sample Backtest (2022–2026) with Honest VIP-0 Fees & Slippage.
 *
 * Fetches real 4h OHLCV candles from Binance public API (cached under state/klines-cache/)
 * and compares:
 *   1. Legacy Toy Scalpers (12bps Grid + 6-bar MeanRev) under real VIP-0 fees (proves fee bleed)
 *   2. Binh Pháp Kỳ Binh (4H Volatility-Targeted Breakout + WarPosture Kill-Switch + ATR Trailing SL + Thối Binh Cooldown)
 *      split across In-Sample (2022–2024: LUNA/FTX/Yen Carry) and Out-of-Sample (2025–2026).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { computeCexWarPosture, computeSlippageBps, computeHonestFillPrice, getVip0Fees } from './binh-phap/cex-war-posture.mjs';
import { classifyCexTerrain, evaluateCexFiveSpies, computeRealizedVolAnnualPct } from './binh-phap/cex-terrain-spies.mjs';
import { evaluateKyBreakout4h } from './binh-phap/cex-ky-chinh-strategies.mjs';

const __filename = fileURLToPath(import.meta.url);
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

export async function fetchBinance4hHistory(symbol = 'BTCUSDT', startMs, endMs, cacheDir) {
  const safeSym = symbol.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const cacheFile = cacheDir ? path.join(cacheDir, `${safeSym}-4h-${Math.floor(startMs / 86400000)}-${Math.floor(endMs / 86400000)}.json`) : '';
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (Array.isArray(cached) && cached.length > 500) return cached;
    } catch { /* refetch */ }
  }

  const out = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(safeSym)}&interval=4h&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Binance klines HTTP ${res.status} for ${safeSym}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      out.push({
        openTime: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
      });
    }
    const lastTs = Number(rows[rows.length - 1][0]);
    if (lastTs <= cursor) break;
    cursor = lastTs + FOUR_HOURS_MS;
    if (rows.length < 1000) break;
  }

  if (cacheFile && out.length > 0) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cacheFile, JSON.stringify(out), { mode: 0o600 });
    } catch { /* non-fatal */ }
  }
  return out;
}

function summarizeRun({ name, equityCurve, trades, totalFees, initialCapital }) {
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
  const variance = barRets.length > 1 ? barRets.reduce((a, b) => a + (b - meanRet) ** 2, 0) / (barRets.length - 1) : 0;
  const stdRet = Math.sqrt(variance);
  const netSharpe = stdRet > 1e-12 ? (meanRet / stdRet) * Math.sqrt(2190) : 0;

  const years = Math.max(0.25, equityCurve.length / 2190);
  const cagrPct = (Math.pow(Math.max(0.01, finalEquity / initialCapital), 1 / years) - 1) * 100;
  const calmar = maxDdPct > 0.01 ? cagrPct / maxDdPct : 0;

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((a, b) => a + b.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;

  return {
    name,
    bars: equityCurve.length,
    trades: trades.length,
    winRatePct: trades.length > 0 ? Math.round((wins.length / trades.length) * 1000) / 10 : 0,
    netReturnPct: Math.round(netReturnPct * 100) / 100,
    cagrPct: Math.round(cagrPct * 100) / 100,
    netSharpe: Math.round(netSharpe * 100) / 100,
    maxMtmDdPct: Math.round(maxDdPct * 100) / 100,
    calmar: Math.round(calmar * 100) / 100,
    profitFactor: Math.round(profitFactor * 100) / 100,
    totalFeesUsd: Math.round(totalFees * 100) / 100,
    finalEquityUsd: Math.round(finalEquity * 100) / 100,
  };
}

/**
 * Simulate Legacy Toy Grid (12bps TP, no stop-loss) under honest VIP-0 fees to prove fee bleed + crash blowup.
 */
export function runLegacyGridSimulation(candles, { initialCapital = 10_000, exchange = 'okx' } = {}) {
  const fees = getVip0Fees(exchange);
  let cash = initialCapital;
  let qty = 0;
  let avgEntry = 0;
  let adds = 0;
  let totalFees = 0;
  const trades = [];
  const equityCurve = [];

  for (let i = 1; i < candles.length; i += 1) {
    const px = candles[i].close;
    const slip = computeSlippageBps(2, 60);
    if (qty === 0) {
      const fill = computeHonestFillPrice({ side: 'buy', last: px, slippageBps: slip });
      const notional = Math.min(800, cash * 0.9);
      const fee = notional * fees.spotTaker;
      if (notional > 50 && cash >= notional + fee) {
        qty = notional / fill;
        avgEntry = fill;
        adds = 1;
        cash -= notional + fee;
        totalFees += fee;
      }
    } else {
      const ret = (px - avgEntry) / avgEntry;
      if (ret >= 0.0012) {
        const fill = computeHonestFillPrice({ side: 'sell', last: px, slippageBps: slip });
        const proceeds = qty * fill;
        const fee = proceeds * fees.spotTaker;
        const pnl = (fill - avgEntry) * qty - fee - (qty * avgEntry * fees.spotTaker);
        cash += proceeds - fee;
        totalFees += fee;
        trades.push({ pnl });
        qty = 0;
        avgEntry = 0;
        adds = 0;
      } else if (ret <= -0.0024 && adds < 5) {
        const fill = computeHonestFillPrice({ side: 'buy', last: px, slippageBps: slip });
        const notional = Math.min(800, cash * 0.9);
        const fee = notional * fees.spotTaker;
        if (notional > 50 && cash >= notional + fee) {
          const addQty = notional / fill;
          avgEntry = (qty * avgEntry + notional) / (qty + addQty);
          qty += addQty;
          adds += 1;
          cash -= notional + fee;
          totalFees += fee;
        }
      }
    }
    equityCurve.push(cash + qty * px);
  }
  return summarizeRun({ name: 'Legacy-Grid-12bps (VIP-0)', equityCurve, trades, totalFees, initialCapital });
}

/**
 * Simulate Binh Pháp Kỳ Binh (4H Volatility-Targeted Breakout + WarPosture Kill-Switch + ATR Trailing SL + Thối Binh).
 */
export function runBinhPhapKyBacktest(candles, { name = 'BinhPhap-Ky-4H', initialCapital = 10_000, exchange = 'binance' } = {}) {
  let cash = initialCapital;
  let peakEquity = initialCapital;
  let position = null;
  let lastSlAtMs = 0;
  let totalFees = 0;
  let dailyRealizedPnl = 0;
  let lastDayKey = '';
  const trades = [];
  const equityCurve = [];

  for (let i = 55; i < candles.length; i += 1) {
    const window = candles.slice(Math.max(0, i - 60), i + 1);
    const bar = candles[i];
    const px = bar.close;
    const dayKey = new Date(bar.openTime).toISOString().slice(0, 10);
    if (dayKey !== lastDayKey) {
      dailyRealizedPnl = 0;
      lastDayKey = dayKey;
    }

    const openMtm = position ? (px - position.avgEntry) * position.qty : 0;
    const equity = cash + (position ? position.qty * px : 0);
    if (equity > peakEquity) peakEquity = equity;

    const warPosture = computeCexWarPosture({
      dailyRealizedPnl,
      openMtmPnl: openMtm,
      equityUsd: equity,
      peakEquityUsd: peakEquity,
      maxDailyLossPct: 0.03,
      maxMtmDdPct: 0.15,
    });
    const realVol = computeRealizedVolAnnualPct(window, 20);
    const slipBps = computeSlippageBps(2, realVol);
    const terrain = classifyCexTerrain({ candles4h: window, spreadBps: 2, annualCarryBps: 200 });
    const fiveSpies = evaluateCexFiveSpies({ candles4h: window, lastPrice: px, annualCarryBps: 200, qwenRegime: 'ranging' });

    const sig = evaluateKyBreakout4h({
      cfg: { capitalAllocated: equity },
      ticker: { venue: exchange, last: px, bid: px * 0.9999, ask: px * 1.0001, annualCarryBps: 200 },
      candles4h: window,
      terrain,
      fiveSpies,
      warPosture,
      position,
      lastSlAtMs,
      equityUsd: equity,
      nowMs: bar.openTime,
    });

    if (sig?.action === 'buy_spot' && !position) {
      const fill = computeHonestFillPrice({ side: 'buy', last: px, slippageBps: slipBps });
      const notional = Math.min(sig.qty * fill, cash * 0.95);
      const fee = notional * sig.feeRate;
      if (notional >= 100 && cash >= notional + fee) {
        const buyQty = notional / fill;
        cash -= notional + fee;
        totalFees += fee;
        position = {
          mode: 'spot',
          qty: buyQty,
          avgEntry: fill,
          entryFee: fee,
          stopPrice: sig.stopPrice,
          peakPrice: fill,
        };
      }
    } else if (sig?.action === 'sell_spot' && position) {
      const fill = computeHonestFillPrice({ side: 'sell', last: px, slippageBps: slipBps });
      const proceeds = position.qty * fill;
      const fee = proceeds * sig.feeRate;
      const netPnl = (fill - position.avgEntry) * position.qty - fee - position.entryFee;
      cash += proceeds - fee;
      totalFees += fee;
      dailyRealizedPnl += netPnl;
      trades.push({ pnl: netPnl, reason: sig.reason });
      if (sig.isStopLoss) lastSlAtMs = bar.openTime;
      position = null;
    } else if (sig?.action === 'update_trail' && position) {
      position.peakPrice = sig.peakPrice;
      position.stopPrice = sig.stopPrice;
    }

    equityCurve.push(cash + (position ? position.qty * px : 0));
  }

  return summarizeRun({ name, equityCurve, trades, totalFees, initialCapital });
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
  const symbol = (args.find((a) => a.startsWith('--symbol='))?.split('=')[1] || 'BTCUSDT').toUpperCase();
  const asJson = args.includes('--json');
  const cacheDir = path.join(os.homedir(), '.local', 'share', 'cashclaw-metal', 'state', 'klines-cache');
  // 2022-01-01 to now (covers LUNA/FTX 2022, Yen Carry 08/2024, and OOS 2025-2026)
  const startMs = Date.UTC(2022, 0, 1);
  const endMs = Date.now();
  const splitMs = Date.UTC(2025, 0, 1);

  fetchBinance4hHistory(symbol, startMs, endMs, cacheDir)
    .then((candles) => {
      const inSample = candles.filter((c) => c.openTime < splitMs);
      const outOfSample = candles.filter((c) => c.openTime >= splitMs);
      const report = {
        symbol,
        totalBars4h: candles.length,
        rangeStart: candles[0] ? new Date(candles[0].openTime).toISOString().slice(0, 10) : null,
        rangeEnd: candles[candles.length - 1] ? new Date(candles[candles.length - 1].openTime).toISOString().slice(0, 10) : null,
        results: [
          runLegacyGridSimulation(candles, { exchange: 'okx' }),
          runBinhPhapKyBacktest(candles, { name: 'BinhPhap-Ky-4H (Full 2022-2026)', exchange: 'binance' }),
          runBinhPhapKyBacktest(inSample, { name: 'BinhPhap-Ky-4H (IS 2022-2024)', exchange: 'binance' }),
          runBinhPhapKyBacktest(outOfSample, { name: 'BinhPhap-Ky-4H (OOS 2025-2026)', exchange: 'binance' }),
        ],
      };
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`\n=== Walk-Forward OOS Backtest (${symbol}, ${report.rangeStart} -> ${report.rangeEnd}, ${report.totalBars4h} 4h bars, VIP-0 Fees + Slippage) ===`);
        console.table(report.results);
      }
    })
    .catch((err) => {
      console.error(`[backtest-oos] failed: ${err?.message || err}`);
      process.exitCode = 1;
    });
}
