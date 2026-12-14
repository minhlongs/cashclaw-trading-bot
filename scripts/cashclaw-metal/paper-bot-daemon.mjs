#!/usr/bin/env node
/**
 * paper-bot-daemon.mjs — 24/7 CashClaw Binh Pháp Paper Trading Daemon (ADR-001, $0 real money).
 *
 * Maps PolyKit's deterministic Sun Tzu architecture onto CEX Spot + Perp paper execution:
 *   1. Thủy Kế / Quân Hình (`cex-war-posture.mjs`): 4-state WarPosture + Hard Kill-Switch (-3% daily / -10% MTM DD)
 *   2. Địa Hình + Dụng Gián (`cex-terrain-spies.mjs`): 5-Terrain Classifier + 5-Spy Counter-Intelligence on 4h candles
 *   3. Kỳ – Chính (`cex-ky-chinh-strategies.mjs`):
 *        - Chính Binh: 2-Leg Delta-Neutral Funding Carry (hurdle >= 15%/yr; 2%/yr -> Cash)
 *        - Kỳ Binh:    4H Volatility-Targeted Donchian Breakout + ATR Trailing SL + Thối Binh 12h Cooldown
 *   4. Honest VIP-0 Execution Simulator: buy@ask, sell@bid, real VIP-0 fees + vol slippage,
 *      live MTM Unrealized PnL + max_drawdown persisted atomically to local Miniflare D1 & durable state JSON.
 *   5. Slow-Loop Qwen4 `:8093` Regime Advisor (20m, non-blocking, fail-open, rich 4h candle + vol context).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  computeCexWarPosture,
  computeSlippageBps,
  computeHonestFillPrice,
} from './binh-phap/cex-war-posture.mjs';
import {
  classifyCexTerrain,
  evaluateCexFiveSpies,
  computeAtr,
  computeRealizedVolAnnualPct,
} from './binh-phap/cex-terrain-spies.mjs';
import {
  evaluateChinhCarry2Leg,
  evaluateKyBreakout4h,
} from './binh-phap/cex-ky-chinh-strategies.mjs';

const __filename = fileURLToPath(import.meta.url);
const VALID_REGIMES = new Set(['ranging', 'trending', 'high_vol_halt']);
const KLINES_TTL_MS = 5 * 60 * 1000;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--') && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

function findD1Sqlite(repoRoot) {
  if (process.env.CASHCLAW_D1_SQLITE) return process.env.CASHCLAW_D1_SQLITE;
  const dir = path.join(repoRoot, '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject');
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return files[0] || '';
  } catch {
    return '';
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.error(`[daemon] write failed (${path.basename(filePath)}): ${err?.message || err}`);
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function fetchBinanceTicker(pair) {
  const sym = pair.replace('/', '').toUpperCase();
  const [spotRes, perpRes] = await Promise.allSettled([
    fetch(`https://api.binance.com/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(sym)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
  ]);
  const spot = spotRes.status === 'fulfilled' ? spotRes.value : null;
  const bid = Number(spot?.bidPrice ?? 0);
  const ask = Number(spot?.askPrice ?? 0);
  const last = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
  if (!(last > 0)) return null;
  const spreadBps = ((ask - bid) / last) * 10_000;
  const perp = perpRes.status === 'fulfilled' ? perpRes.value : null;
  const fundingRate8h = Number(perp?.lastFundingRate ?? 0);
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;
  return { venue: 'binance', pair, bid, ask, last, spreadBps, annualCarryBps, ts: Date.now() };
}

async function fetchOkxTicker(pair) {
  const instId = pair.replace('/', '-').toUpperCase();
  const swapId = `${instId}-SWAP`;
  const [spotRes, fundRes] = await Promise.allSettled([
    fetch(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(swapId)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
  ]);
  const row = spotRes.status === 'fulfilled' ? spotRes.value?.data?.[0] : null;
  const bid = Number(row?.bidPx ?? 0);
  const ask = Number(row?.askPx ?? 0);
  const last = Number(row?.last ?? (bid > 0 && ask > 0 ? (bid + ask) / 2 : 0));
  if (!(last > 0)) return null;
  const spreadBps = bid > 0 && ask > 0 ? ((ask - bid) / last) * 10_000 : 2;
  const fRow = fundRes.status === 'fulfilled' ? fundRes.value?.data?.[0] : null;
  const fundingRate8h = Number(fRow?.fundingRate ?? 0);
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;
  return { venue: 'okx', pair, bid: bid || last, ask: ask || last, last, spreadBps, annualCarryBps, ts: Date.now() };
}

export async function fetchPublicTicker(exchange, pair) {
  const primary = exchange === 'okx' ? fetchOkxTicker : fetchBinanceTicker;
  const fallback = exchange === 'okx' ? fetchBinanceTicker : fetchOkxTicker;
  const [p, f] = await Promise.allSettled([primary(pair), fallback(pair)]);
  const main = p.status === 'fulfilled' && p.value ? p.value : f.status === 'fulfilled' ? f.value : null;
  const alt = p.status === 'fulfilled' && p.value && f.status === 'fulfilled' && f.value ? f.value : null;
  if (!main) return null;
  return { ...main, crossVenueMid: alt?.last ?? null };
}

async function fetch4hCandles(exchange, pair, cacheMap) {
  const key = `${exchange}:${pair}`;
  const cached = cacheMap.get(key);
  if (cached && Date.now() - cached.fetchedAt < KLINES_TTL_MS && cached.candles.length >= 30) {
    return cached.candles;
  }
  let candles = [];
  try {
    if (exchange === 'okx') {
      const instId = pair.replace('/', '-').toUpperCase();
      const res = await fetch(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=4H&limit=65`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const j = await res.json();
        candles = (j?.data || [])
          .map((r) => ({ openTime: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }))
          .reverse();
      }
    }
    if (candles.length < 30) {
      const sym = pair.replace('/', '').toUpperCase();
      const res = await fetch(`https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=4h&limit=65`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const rows = await res.json();
        candles = (rows || []).map((r) => ({
          openTime: Number(r[0]),
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
        }));
      }
    }
  } catch { /* fallback to prior cache */ }
  if (candles.length >= 30) {
    cacheMap.set(key, { fetchedAt: Date.now(), candles });
    return candles;
  }
  return cached?.candles || [];
}

export function parseRegimeJson(rawText) {
  const text = String(rawText || '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    const regime = String(obj?.regime || '').trim().toLowerCase();
    if (!VALID_REGIMES.has(regime)) return null;
    const confidence = Math.max(0, Math.min(1, Number(obj?.confidence ?? 0.5) || 0.5));
    const note = String(obj?.note || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
    return { regime, confidence, note };
  } catch {
    return null;
  }
}

async function runSlowLoopRegimeAdvisor({ gatewayPort, apiKeyFile, stateDir, marketSnapshot }) {
  try {
    const apiKey = apiKeyFile && fs.existsSync(apiKeyFile) ? fs.readFileSync(apiKeyFile, 'utf8').trim() : '';
    if (!apiKey) {
      console.warn('[advisor] fail-open (missing api-key.secret) — keeping prior regime');
      return null;
    }
    const prompt = [
      'You are a quantitative CEX regime classifier (Spy #5 of Binh Phap). Classify the current 4H market regime into strictly one of: "ranging", "trending", or "high_vol_halt".',
      `Live 4H market snapshot (price, 24h%, realizedVol%, ATR%, annualCarryBps, terrain): ${JSON.stringify(marketSnapshot)}`,
      'Reply with ONLY a compact JSON object: {"regime":"ranging|trending|high_vol_halt","confidence":0.0-1.0,"note":"<=10 words"}',
    ].join('\n');
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'X-Kit-Id': 'cashclawkit',
        'X-Kit-Priority': 'p2',
      },
      body: JSON.stringify({
        model: 'Qwen4-35B-A3B',
        max_tokens: 160,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      console.warn(`[advisor] fail-open (HTTP ${res.status}) — keeping prior regime`);
      return null;
    }
    const data = await res.json();
    const contentText = Array.isArray(data?.content)
      ? data.content.map((c) => c?.text || '').join('\n')
      : String(data?.choices?.[0]?.message?.content || '');
    const parsed = parseRegimeJson(contentText);
    if (!parsed) {
      console.warn('[advisor] fail-open (unparseable regime JSON) — keeping prior regime');
      return null;
    }
    const out = { ...parsed, updatedAtMs: Date.now(), source: 'qwen4-8093' };
    writeJsonAtomic(path.join(stateDir, 'regime-advisor.json'), out);
    console.log(`[advisor] Qwen4 :${gatewayPort} regime=${out.regime} conf=${out.confidence.toFixed(2)} note="${out.note}"`);
    return out;
  } catch (err) {
    console.warn(`[advisor] fail-open (${err?.message || err}) — keeping prior regime`);
    return null;
  }
}

export function computePositionMtmUsd(pos, ticker) {
  if (!pos || !(pos.qty > 0) || !(ticker?.last > 0)) return 0;
  if (pos.mode === '2leg') {
    // Funding payments are already booked into bots.total_pnl & dailyRealizedPnl on accrue_funding;
    // MTM strictly tracks unrealized mark-to-market spread/basis PnL to avoid double-counting.
    const spotMtm = (ticker.bid - pos.spotEntry) * pos.qty;
    const perpMtm = (pos.perpEntry - ticker.ask) * pos.qty;
    return spotMtm + perpMtm;
  }
  return (ticker.bid - pos.avgEntry) * pos.qty;
}

/**
 * Atomic D1 persistence for Binh Pháp paper executions (Honest VIP-0 fill prices & fees).
 */
export function recordPaperExecution(db, { bot, signal, ticker, slippageBps = 2, stateStore }) {
  const now = Date.now();
  const prev = stateStore.positions[bot.id] || null;
  const qty = Number(signal?.qty ?? prev?.qty ?? 0);
  const lastPx = Number(ticker?.last ?? 0);
  if (!Number.isFinite(lastPx) || lastPx <= 0) {
    throw new Error(`Invalid ticker price=${ticker?.last}`);
  }
  if (signal.action !== 'accrue_funding' && signal.action !== 'update_trail' && (!Number.isFinite(qty) || qty <= 0)) {
    throw new Error(`Invalid paper execution qty=${signal?.qty}`);
  }
  const tradeId = `tr_${bot.id}_${now}_${crypto.randomBytes(3).toString('hex')}`;

  if (signal.action === 'update_trail' && prev) {
    stateStore.positions[bot.id] = { ...prev, peakPrice: signal.peakPrice, stopPrice: signal.stopPrice };
    return { realizedDelta: 0 };
  }

  if (signal.action === 'accrue_funding' && prev && prev.mode === '2leg') {
    const payment = Number(signal.paymentUsd || 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE bots SET total_pnl = total_pnl + ?, last_tick_at = ?, updated_at = ? WHERE id = ?').run(payment, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    stateStore.positions[bot.id] = { ...prev, lastFundingMs: now, accruedFundingUsd: (prev.accruedFundingUsd || 0) + payment };
    console.log(`[daemon] [FUNDING] ${bot.id} ${signal.reason}`);
    return { realizedDelta: payment };
  }

  if (signal.action === 'open_2leg') {
    const spotFill = computeHonestFillPrice({ side: 'buy', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const perpFill = computeHonestFillPrice({ side: 'sell', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const totalFee = qty * spotFill * signal.spotFeeRate + qty * perpFill * signal.perpFeeRate;
    const microQty = Math.round(qty * 1e6);
    const microNotional = Math.max(0, Math.round(qty * spotFill * 1e6));
    const microMargin = Math.max(0, Math.round((qty * spotFill + signal.marginUsd) * 1e6));
    const capUsed = Math.max(0, Math.round((qty * spotFill + signal.marginUsd) * 100) / 100);

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'buy', ?, NULL, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, spotFill, qty, -totalFee, totalFee, now, now, now);
      db.prepare(
        `INSERT INTO paper_ledger_positions (bot_id, symbol, signed_qty_base, open_notional_micro_usd, open_margin_micro_usd, fencing_token, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(bot_id, symbol) DO UPDATE SET
           signed_qty_base = excluded.signed_qty_base,
           open_notional_micro_usd = excluded.open_notional_micro_usd,
           open_margin_micro_usd = excluded.open_margin_micro_usd,
           fencing_token = paper_ledger_positions.fencing_token + 1,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(bot.id, bot.pair, microQty, microNotional, microMargin, now);
      db.prepare(
        `UPDATE bots SET capital_used = ?, total_pnl = total_pnl - ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(capUsed, totalFee, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    stateStore.positions[bot.id] = {
      mode: '2leg',
      qty,
      spotEntry: spotFill,
      perpEntry: perpFill,
      marginUsd: signal.marginUsd,
      entryFee: totalFee,
      lastFundingMs: now,
      accruedFundingUsd: 0,
    };
    console.log(`[daemon] [CHINH-OPEN] ${bot.id} 2-LEG ${qty.toFixed(4)} ${bot.pair} spot@${spotFill.toFixed(2)} perp@${perpFill.toFixed(2)} fee=$${totalFee.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: -totalFee };
  }

  if (signal.action === 'close_2leg' && prev && prev.mode === '2leg') {
    const spotExit = computeHonestFillPrice({ side: 'sell', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const perpExit = computeHonestFillPrice({ side: 'buy', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const exitFee = prev.qty * spotExit * signal.spotFeeRate + prev.qty * perpExit * signal.perpFeeRate;
    const netPnl = (spotExit - prev.spotEntry) * prev.qty + (prev.perpEntry - perpExit) * prev.qty - exitFee;
    const fullCarryTradePnl = netPnl + (prev.accruedFundingUsd || 0) - (prev.entryFee || 0);
    const winInc = fullCarryTradePnl > 0 ? 1 : 0;
    const lossInc = fullCarryTradePnl <= 0 ? 1 : 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, prev.spotEntry, spotExit, prev.qty, netPnl, exitFee, now, now, now);
      db.prepare(
        `UPDATE paper_ledger_positions SET signed_qty_base = 0, open_notional_micro_usd = 0, open_margin_micro_usd = 0, fencing_token = fencing_token + 1, updated_at_ms = ? WHERE bot_id = ? AND symbol = ?`,
      ).run(now, bot.id, bot.pair);
      db.prepare(
        `UPDATE bots SET capital_used = 0, total_pnl = total_pnl + ?, win_count = win_count + ?, loss_count = loss_count + ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(netPnl, winInc, lossInc, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    delete stateStore.positions[bot.id];
    console.log(`[daemon] [CHINH-CLOSE] ${bot.id} 2-LEG ${prev.qty.toFixed(4)} ${bot.pair} pnl=${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: netPnl };
  }

  if (signal.action === 'buy_spot') {
    const fill = computeHonestFillPrice({ side: 'buy', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const fee = qty * fill * signal.feeRate;
    const microQty = Math.round(qty * 1e6);
    const microNotional = Math.max(0, Math.round(qty * fill * 1e6));
    const capUsed = Math.max(0, Math.round(qty * fill * 100) / 100);

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'buy', ?, NULL, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, fill, qty, -fee, fee, now, now, now);
      db.prepare(
        `INSERT INTO paper_ledger_positions (bot_id, symbol, signed_qty_base, open_notional_micro_usd, open_margin_micro_usd, fencing_token, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(bot_id, symbol) DO UPDATE SET
           signed_qty_base = excluded.signed_qty_base,
           open_notional_micro_usd = excluded.open_notional_micro_usd,
           open_margin_micro_usd = excluded.open_margin_micro_usd,
           fencing_token = paper_ledger_positions.fencing_token + 1,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(bot.id, bot.pair, microQty, microNotional, microNotional, now);
      db.prepare(
        `UPDATE bots SET capital_used = ?, total_pnl = total_pnl - ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(capUsed, fee, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    stateStore.positions[bot.id] = {
      mode: 'spot',
      qty,
      avgEntry: fill,
      entryFee: fee,
      stopPrice: signal.stopPrice,
      peakPrice: fill,
    };
    console.log(`[daemon] [KY-OPEN] ${bot.id} BUY ${qty.toFixed(5)} ${bot.pair} @${fill.toFixed(2)} sl=${signal.stopPrice.toFixed(2)} fee=$${fee.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: -fee };
  }

  if (signal.action === 'sell_spot' && prev && prev.mode === 'spot') {
    const sellQty = Math.min(prev.qty, qty);
    const fill = computeHonestFillPrice({ side: 'sell', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const sellFee = sellQty * fill * signal.feeRate;
    const netPnl = (fill - prev.avgEntry) * sellQty - sellFee;
    const allocEntryFee = prev.qty > 0 ? (prev.entryFee || 0) * (sellQty / prev.qty) : 0;
    const fullSpotTradePnl = netPnl - allocEntryFee;
    const winInc = fullSpotTradePnl > 0 ? 1 : 0;
    const lossInc = fullSpotTradePnl <= 0 ? 1 : 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, prev.avgEntry, fill, sellQty, netPnl, sellFee, now, now, now);
      db.prepare(
        `UPDATE paper_ledger_positions SET signed_qty_base = 0, open_notional_micro_usd = 0, open_margin_micro_usd = 0, fencing_token = fencing_token + 1, updated_at_ms = ? WHERE bot_id = ? AND symbol = ?`,
      ).run(now, bot.id, bot.pair);
      db.prepare(
        `UPDATE bots SET capital_used = 0, total_pnl = total_pnl + ?, win_count = win_count + ?, loss_count = loss_count + ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(netPnl, winInc, lossInc, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    delete stateStore.positions[bot.id];
    if (signal.isStopLoss) {
      stateStore.lastSlAtMs[bot.id] = now;
    }
    console.log(`[daemon] [KY-CLOSE] ${bot.id} SELL ${sellQty.toFixed(5)} ${bot.pair} @${fill.toFixed(2)} pnl=${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: netPnl };
  }

  return { realizedDelta: 0 };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(args['repo-root'] || process.env.CASHCLAW_REPO_ROOT || process.cwd());
  const stateDir = path.resolve(args['state-dir'] || path.join(repoRoot, '.cashclaw-metal-state'));
  const intervalMs = Math.max(10, Number(args['interval-sec']) || 30) * 1000;
  const advisorIntervalMs = Math.max(300, Number(args['advisor-interval-sec']) || 1200) * 1000;
  const gatewayPort = Number(args['gateway-port'] || process.env.CASHCLAW_GATEWAY_PORT || 8093);
  const apiKeyFile = args['api-key-file'] || path.join(path.dirname(stateDir), 'api-key.secret');
  const pauseFile = path.join(stateDir, 'pause.flag');
  const hbFile = path.join(stateDir, 'ticker-heartbeat.json');
  const stateFile = path.join(stateDir, 'binh-phap-positions.json');
  const telemetryFile = path.join(stateDir, 'binh-phap-telemetry.json');

  const stateStore = readJsonSafe(stateFile, {
    positions: {},
    lastSlAtMs: {},
    botPeaks: {},
    peakEquityUsd: 0,
    dailyKey: new Date().toISOString().slice(0, 10),
    dailyRealizedPnl: 0,
  });
  stateStore.positions ||= {};
  stateStore.lastSlAtMs ||= {};
  stateStore.botPeaks ||= {};

  const hb = {
    pid: process.pid,
    startedAtMs: Date.now(),
    lastTickMs: null,
    lastStatus: 'starting',
    consecutiveFailures: 0,
    ticks: 0,
    regime: 'ranging',
    posture: 'CHINH_CHIEN',
  };
  writeJsonAtomic(hbFile, hb);
  console.log(`[daemon] started pid=${process.pid} mode=BINH-PHAP-VIP0-PAPER repo=${repoRoot} interval=${intervalMs / 1000}s advisor=${advisorIntervalMs / 1000}s`);

  let stopping = false;
  let wakeSleep = null;
  const stop = () => {
    stopping = true;
    if (wakeSleep) wakeSleep();
    console.log('[daemon] stopping');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const klinesCache = new Map();
  let lastAdvisorMs = 0;
  let advisorInFlight = false;
  let currentRegime = readJsonSafe(path.join(stateDir, 'regime-advisor.json'), {})?.regime || 'ranging';

  while (!stopping) {
    let advisorSnapshot = null;
    if (fs.existsSync(pauseFile)) {
      hb.lastStatus = 'paused';
      writeJsonAtomic(hbFile, hb);
    } else {
      const t0 = Date.now();
      const today = new Date().toISOString().slice(0, 10);
      if (stateStore.dailyKey !== today) {
        stateStore.dailyKey = today;
        stateStore.dailyRealizedPnl = 0;
      }

      const sqlitePath = findD1Sqlite(repoRoot);
      if (!sqlitePath || !fs.existsSync(sqlitePath)) {
        hb.consecutiveFailures += 1;
        hb.lastStatus = 'fail';
        writeJsonAtomic(hbFile, hb);
        console.error('[daemon] local D1 sqlite missing');
      } else {
        const db = new DatabaseSync(sqlitePath);
        try {
          db.exec('PRAGMA busy_timeout = 3000;');
          const bots = db.prepare("SELECT * FROM bots WHERE status = 'paper_test' ORDER BY id ASC").all();

          const botContexts = [];
          let totalAllocated = 0;
          let totalRealized = 0;
          let totalOpenMtm = 0;

          for (const bot of bots) {
            totalAllocated += Number(bot.capital_allocated ?? 10_000);
            totalRealized += Number(bot.total_pnl ?? 0);
            const [ticker, candles4h] = await Promise.all([
              fetchPublicTicker(bot.exchange, bot.pair),
              fetch4hCandles(bot.exchange, bot.pair, klinesCache),
            ]);
            if (!ticker || !(ticker.last > 0)) continue;
            const pos = stateStore.positions[bot.id] || null;
            const mtm = computePositionMtmUsd(pos, ticker);
            totalOpenMtm += mtm;
            botContexts.push({ bot, ticker, candles4h, pos, mtm });
          }

          const baseEquity = Math.max(1000, totalAllocated);
          const equityUsd = Math.max(100, baseEquity + totalRealized + totalOpenMtm);
          stateStore.peakEquityUsd = Math.max(stateStore.peakEquityUsd || baseEquity, equityUsd);
          const warPosture = computeCexWarPosture({
            dailyRealizedPnl: stateStore.dailyRealizedPnl,
            openMtmPnl: totalOpenMtm,
            equityUsd,
            peakEquityUsd: stateStore.peakEquityUsd,
          });

          const botTelemetry = [];
          const snapList = [];

          for (const { bot, ticker, candles4h, pos, mtm } of botContexts) {
            let cfg = {};
            try { cfg = JSON.parse(bot.config_json || '{}'); } catch { cfg = {}; }
            const role = cfg.binhPhapRole || (bot.strategy === 'h3_maker' ? 'chinh_carry_2leg' : 'ky_breakout_4h');
            const terrain = classifyCexTerrain({
              candles4h,
              spreadBps: ticker.spreadBps,
              annualCarryBps: ticker.annualCarryBps,
              carryHurdleBps: Number(cfg.carryHurdleBps ?? 1500),
            });
            const fiveSpies = evaluateCexFiveSpies({
              candles4h,
              lastPrice: ticker.last,
              annualCarryBps: ticker.annualCarryBps,
              crossVenueMid: ticker.crossVenueMid,
              qwenRegime: currentRegime,
            });
            const realVol = computeRealizedVolAnnualPct(candles4h, 20);
            const atr = computeAtr(candles4h, 14);
            const slipBps = computeSlippageBps(ticker.spreadBps, realVol);
            const change24hPct = candles4h.length >= 7 && candles4h[candles4h.length - 7].close > 0
              ? ((ticker.last - candles4h[candles4h.length - 7].close) / candles4h[candles4h.length - 7].close) * 100
              : 0;

            snapList.push({
              pair: bot.pair,
              venue: ticker.venue,
              last: Number(ticker.last.toFixed(2)),
              change24hPct: Number(change24hPct.toFixed(2)),
              realizedVolPct: Number(realVol.toFixed(1)),
              atrPct: ticker.last > 0 ? Number(((atr / ticker.last) * 100).toFixed(2)) : 0,
              carryBps: Math.round(ticker.annualCarryBps),
              terrain: terrain.terrain,
            });

            const botEquity = Math.max(100, Number(bot.capital_allocated ?? 10_000) + Number(bot.total_pnl ?? 0) + mtm);
            const sig = role === 'chinh_carry_2leg'
              ? evaluateChinhCarry2Leg({ cfg: { ...cfg, capitalAllocated: bot.capital_allocated }, ticker, terrain, warPosture, position: pos, equityUsd: botEquity })
              : evaluateKyBreakout4h({
                  cfg: { ...cfg, capitalAllocated: bot.capital_allocated },
                  ticker,
                  candles4h,
                  terrain,
                  fiveSpies,
                  warPosture,
                  position: pos,
                  lastSlAtMs: stateStore.lastSlAtMs[bot.id] || 0,
                  equityUsd: botEquity,
                });

            let realizedDelta = 0;
            if (sig) {
              const execRes = recordPaperExecution(db, { bot, signal: sig, ticker, slippageBps: slipBps, stateStore });
              realizedDelta = execRes.realizedDelta;
              stateStore.dailyRealizedPnl += realizedDelta;
              writeJsonAtomic(stateFile, stateStore);
            }
            const updatedBotEquity = Math.max(100, Number(bot.capital_allocated ?? 10_000) + Number(bot.total_pnl ?? 0) + realizedDelta + computePositionMtmUsd(stateStore.positions[bot.id], ticker));
            const prevBotPeak = Number(stateStore.botPeaks[bot.id] || 0);
            const botPeak = Math.max(prevBotPeak || Number(bot.capital_allocated ?? 10_000), updatedBotEquity);
            stateStore.botPeaks[bot.id] = botPeak;
            const curDdPct = botPeak > 0 ? Math.max(0, ((botPeak - updatedBotEquity) / botPeak) * 100) : 0;
            const nextMaxDd = Math.max(Number(bot.max_drawdown ?? 0), Math.round(curDdPct * 100) / 100);
            db.prepare('UPDATE bots SET max_drawdown = ?, last_tick_at = ?, updated_at = ? WHERE id = ?').run(nextMaxDd, Date.now(), Date.now(), bot.id);

            botTelemetry.push({
              id: bot.id,
              role,
              pair: bot.pair,
              last: Number(ticker.last.toFixed(2)),
              carryBps: Math.round(ticker.annualCarryBps),
              terrain: terrain.terrain,
              spies: `${fiveSpies.score}/5`,
              mtmUsd: Math.round(mtm * 100) / 100,
              reason: terrain.reason,
            });
          }

          if (snapList.length > 0) advisorSnapshot = snapList;
          writeJsonAtomic(stateFile, stateStore);
          writeJsonAtomic(telemetryFile, {
            updatedAtMs: Date.now(),
            posture: warPosture.mode,
            killSwitchTriggered: warPosture.killSwitchTriggered,
            openMtmUsd: Math.round(totalOpenMtm * 100) / 100,
            mtmDdPct: Math.round(warPosture.mtmDdPct * 10_000) / 100,
            dailyRealizedPnl: Math.round(stateStore.dailyRealizedPnl * 100) / 100,
            equityUsd: Math.round(equityUsd * 100) / 100,
            bots: botTelemetry,
          });

          const elapsedMs = Date.now() - t0;
          hb.ticks += 1;
          hb.lastTickMs = Date.now();
          hb.lastStatus = 'ok';
          hb.consecutiveFailures = 0;
          hb.regime = currentRegime;
          hb.posture = warPosture.mode;
          hb.elapsedMs = elapsedMs;
          writeJsonAtomic(hbFile, hb);
          console.log(
            `[ticker] tick #${hb.ticks} ok — posture=${warPosture.mode} dd=${(warPosture.mtmDdPct * 100).toFixed(2)}% mtm=${totalOpenMtm >= 0 ? '+' : ''}$${totalOpenMtm.toFixed(2)} ${botTelemetry.map((b) => `${b.pair}=${b.last}(${b.terrain}/${b.spies})`).join(' ')} elapsedMs=${elapsedMs}`,
          );
        } catch (err) {
          hb.ticks += 1;
          hb.lastTickMs = Date.now();
          hb.lastStatus = 'fail';
          hb.consecutiveFailures += 1;
          writeJsonAtomic(hbFile, hb);
          console.error(`[ticker] tick #${hb.ticks} fail — ${err?.message || err}`);
        } finally {
          db.close();
        }
      }
    }

    // Slow-Loop Qwen4 :8093 Regime Advisor runs non-blocking AFTER db.close()
    if (
      !stopping &&
      !advisorInFlight &&
      advisorSnapshot &&
      (lastAdvisorMs === 0 || Date.now() - lastAdvisorMs >= advisorIntervalMs)
    ) {
      lastAdvisorMs = Date.now();
      advisorInFlight = true;
      runSlowLoopRegimeAdvisor({ gatewayPort, apiKeyFile, stateDir, marketSnapshot: advisorSnapshot })
        .then((advised) => {
          if (advised?.regime) {
            currentRegime = advised.regime;
            hb.regime = currentRegime;
            writeJsonAtomic(hbFile, hb);
          }
        })
        .catch(() => { /* already logged fail-open */ })
        .finally(() => {
          advisorInFlight = false;
        });
    }

    if (!stopping) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, intervalMs);
        wakeSleep = () => {
          clearTimeout(timer);
          wakeSleep = null;
          resolve();
        };
      });
    }
  }
  process.exit(0);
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
  main().catch((err) => {
    console.error(`[daemon] fatal: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
