#!/usr/bin/env node
/**
 * paper-bot-daemon.mjs — 24/7 CashClaw Binh Pháp v2 Paper Trading Daemon (ADR-001, $0 real money).
 *
 * P0 + P1 + P2 Upgraded Engine:
 *   - Real Perp `bookTicker` (`perpBid`/`perpAsk`/`perpLast`) + `markPrice` + `fundingRate8h` (captures basis risk!)
 *   - Strictly evaluates CLOSED 4H candles (`candles.slice(0, -1)`) for signals (zero live repainting)
 *     while checking Intrabar ATR Hard Stop-Loss on every 30s tick
 *   - Deadlock-free `AN_BINH` 72h cooldown + `equityAtUtcMidnight` intraday loss + fail-closed MTM cache on timeout
 *   - Chính Binh 2-Leg Delta-Neutral Carry (3-period persistence, exact 00/08/16 UTC settlement)
 *   - Kỳ Binh Perp 2-Way (Long + Short, VIP-0 Perp fees, ATR 2.8x intrabar SL + 4H-close Donchian exit, Thối Binh 12h)
 *   - Slow-Loop Qwen4 `:8093` Regime Advisor (20m, non-blocking after db.close(), fail-open)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBinhPhapDb, resolveBinhPhapDbPath } from './binh-phap-db.mjs';
import {
  computeCexWarPosture,
  computeSlippageBps,
  computeHonestFillPrice,
  getNextFundingSettlementMs,
  FUNDING_INTERVAL_MS,
  DEFAULT_MAX_MTM_DD_PCT,
} from './binh-phap/cex-war-posture.mjs';
import {
  classifyCexTerrain,
  evaluateCexFiveSpies,
  computeAtr,
  computeRealizedVolAnnualPct,
} from './binh-phap/cex-terrain-spies.mjs';
import {
  evaluateChinhCarry2Leg,
  evaluateKyPerp2Way4h,
} from './binh-phap/cex-ky-chinh-strategies.mjs';
import {
  createMetalRunEventSink,
  evaluateMetalStopTrigger,
  evaluateMetalTradingStateGate,
  mapWarPostureToTradingState,
} from './nautilus-parity-sink.mjs';

export {
  createMetalRunEventSink,
  evaluateMetalStopTrigger,
  evaluateMetalTradingStateGate,
  mapWarPostureToTradingState,
};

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

export function resolveFleetTelemetryPath(explicitPath) {
  if (explicitPath) return { filePath: path.resolve(explicitPath), explicit: true };
  if (process.env.CASHCLAW_FLEET_TELEMETRY_FILE) {
    return { filePath: path.resolve(process.env.CASHCLAW_FLEET_TELEMETRY_FILE), explicit: true };
  }
  return {
    filePath: path.join(os.homedir(), '.local', 'share', 'quantkit', 'fleet-telemetry', 'cashclaw.json'),
    explicit: false,
  };
}

export function emitFleetTelemetry(
  {
    status = 'ok',
    pid = process.pid,
    tickCount = 0,
    mtmPnl = 0,
    drawdownPct = 0,
    posture = 'CHINH_CHIEN',
    regime = 'ranging',
    equityUsd = null,
    updatedAtMs = Date.now(),
  } = {},
  { telemetryFile } = {},
) {
  const { filePath, explicit } = resolveFleetTelemetryPath(telemetryFile);
  const parentDir = path.dirname(filePath);
  if (!explicit && !fs.existsSync(parentDir)) {
    return { written: false, path: filePath, reason: 'parent-missing' };
  }
  const tsMs = Number.isFinite(Number(updatedAtMs)) ? Number(updatedAtMs) : Date.now();
  const payload = {
    service: 'cashclaw',
    status: String(status || 'unknown'),
    pid: pid ?? null,
    tickCount: Number(tickCount ?? 0) || 0,
    mtmPnl: Number.isFinite(Number(mtmPnl)) ? Math.round(Number(mtmPnl) * 100) / 100 : 0,
    drawdownPct: Number.isFinite(Number(drawdownPct)) ? Math.round(Number(drawdownPct) * 100) / 100 : 0,
    posture: String(posture || 'CHINH_CHIEN'),
    regime: String(regime || 'ranging'),
    ...(equityUsd != null && Number.isFinite(Number(equityUsd)) ? { equityUsd: Math.round(Number(equityUsd) * 100) / 100 } : {}),
    updatedAt: new Date(tsMs).toISOString(),
    updatedAtMs: tsMs,
    paperOnly: true,
  };
  let tmp = null;
  try {
    if (explicit) fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
    return { written: true, path: filePath, payload };
  } catch (err) {
    if (tmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    console.warn(`[daemon] fleet telemetry write skipped (${path.basename(filePath)}): ${err?.message || err}`);
    return { written: false, path: filePath, error: String(err?.message || err) };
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
  const [spotRes, perpBookRes, premRes] = await Promise.allSettled([
    fetch(`https://api.binance.com/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(sym)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=${encodeURIComponent(sym)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
  ]);
  const spot = spotRes.status === 'fulfilled' ? spotRes.value : null;
  const bid = Number(spot?.bidPrice ?? 0);
  const ask = Number(spot?.askPrice ?? 0);
  const last = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
  if (!(last > 0)) return null;
  const spreadBps = ((ask - bid) / last) * 10_000;

  const pBook = perpBookRes.status === 'fulfilled' ? perpBookRes.value : null;
  const prem = premRes.status === 'fulfilled' ? premRes.value : null;
  const markPrice = Number(prem?.markPrice ?? last) || last;
  const perpBid = Number(pBook?.bidPrice ?? markPrice) || markPrice;
  const perpAsk = Number(pBook?.askPrice ?? markPrice) || markPrice;
  const perpLast = perpBid > 0 && perpAsk > 0 ? (perpBid + perpAsk) / 2 : markPrice;
  const fundingRate8h = Number(prem?.lastFundingRate ?? 0);
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;

  return {
    venue: 'binance',
    pair,
    bid,
    ask,
    last,
    perpBid,
    perpAsk,
    perpLast,
    markPrice,
    spreadBps,
    fundingRate8h: Number.isFinite(fundingRate8h) ? fundingRate8h : 0,
    annualCarryBps,
    ts: Date.now(),
  };
}

async function fetchOkxTicker(pair) {
  const instId = pair.replace('/', '-').toUpperCase();
  const swapId = `${instId}-SWAP`;
  const [spotRes, swapRes, fundRes] = await Promise.allSettled([
    fetch(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(swapId)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(swapId)}`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)),
  ]);
  const row = spotRes.status === 'fulfilled' ? spotRes.value?.data?.[0] : null;
  const bid = Number(row?.bidPx ?? 0);
  const ask = Number(row?.askPx ?? 0);
  const last = Number(row?.last ?? (bid > 0 && ask > 0 ? (bid + ask) / 2 : 0));
  if (!(last > 0)) return null;
  const spreadBps = bid > 0 && ask > 0 ? ((ask - bid) / last) * 10_000 : 2;

  const sRow = swapRes.status === 'fulfilled' ? swapRes.value?.data?.[0] : null;
  const perpBid = Number(sRow?.bidPx ?? last) || last;
  const perpAsk = Number(sRow?.askPx ?? last) || last;
  const perpLast = Number(sRow?.last ?? (perpBid + perpAsk) / 2) || last;
  const fRow = fundRes.status === 'fulfilled' ? fundRes.value?.data?.[0] : null;
  const fundingRate8h = Number(fRow?.fundingRate ?? 0);
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;

  return {
    venue: 'okx',
    pair,
    bid: bid || last,
    ask: ask || last,
    last,
    perpBid,
    perpAsk,
    perpLast,
    markPrice: perpLast,
    spreadBps,
    fundingRate8h: Number.isFinite(fundingRate8h) ? fundingRate8h : 0,
    annualCarryBps,
    ts: Date.now(),
  };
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

/**
 * Fetches CLOSED 4H candles only (`slice(0, -1)` drops the in-progress candle -> zero live repainting!).
 */
async function fetchClosed4hCandles(exchange, pair, cacheMap) {
  const key = `${exchange}:${pair}`;
  const cached = cacheMap.get(key);
  if (cached && Date.now() - cached.fetchedAt < KLINES_TTL_MS && cached.candles.length >= 60) {
    return cached.candles;
  }
  let rawCandles = [];
  try {
    if (exchange === 'okx') {
      const instId = pair.replace('/', '-').toUpperCase() + '-SWAP';
      const res = await fetch(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=4H&limit=260`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const j = await res.json();
        rawCandles = (j?.data || [])
          .map((r) => ({ openTime: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }))
          .reverse();
      }
    }
    if (rawCandles.length < 200) {
      const sym = pair.replace('/', '').toUpperCase();
      const res = await fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=4h&limit=260`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const rows = await res.json();
        rawCandles = (rows || []).map((r) => ({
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
  // Drop the last in-progress bar so indicators only ever see CLOSED 4H bars
  const closed = rawCandles.length > 1 ? rawCandles.slice(0, -1) : [];
  if (closed.length >= 60) {
    cacheMap.set(key, { fetchedAt: Date.now(), candles: closed });
    return closed;
  }
  return cached?.candles || [];
}

let regimeJsonParseFailures = 0;

// Running counter of regime-JSON parse failures. Incremented (and logged) on every
// unparseable advisor response so the rate can be measured before/after a fix.
export function regimeJsonParseFailureCount() {
  return regimeJsonParseFailures;
}

function regimeParseFailure(reason) {
  regimeJsonParseFailures += 1;
  console.warn(`[advisor] parse failure #${regimeJsonParseFailures} (${reason}) — keeping prior regime`);
  return null;
}

function validateRegimeObj(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return regimeParseFailure('non-object value');
  }
  const regime = String(obj.regime || '').trim().toLowerCase();
  if (!VALID_REGIMES.has(regime)) {
    return regimeParseFailure(`invalid regime: ${JSON.stringify(obj.regime)}`);
  }
  const rawConf = Number(obj.confidence);
  const confidence = Math.max(0, Math.min(1, Number.isFinite(rawConf) ? rawConf : 0.5));
  const note = String(obj.note || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
  return { regime, confidence, note };
}

// Robustly extract and validate a regime JSON object from raw model output.
// Handles: markdown fences (```json ... ```), leading/trailing text, extra fields,
// missing fields, out-of-range confidence, and non-object values. Fail-open: returns
// null (caller keeps prior regime) on any unparseable input.
export function parseRegimeJson(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return regimeParseFailure('empty text');
  }

  // Strip surrounding markdown fences: ```json ... ``` or ``` ... ```
  let candidate = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');

  // Walk brace depth to capture the outermost JSON object (tolerates leading and
  // trailing text around the object, and nested braces inside string values).
  let start = -1;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escape) { escape = false; }
      else if (ch === '\\') { escape = true; }
      else if (ch === '"') { inString = false; }
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth += 1; continue; }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        const objText = candidate.slice(start, i + 1);
        try {
          return validateRegimeObj(JSON.parse(objText));
        } catch {
          return regimeParseFailure('invalid JSON object');
        }
      }
    }
  }

  // Fallback: try the whole (fence-stripped) text as JSON.
  try {
    return validateRegimeObj(JSON.parse(candidate));
  } catch {
    return regimeParseFailure('no JSON object found');
  }
}

// Static system prompt prefix for llama serve --kv-unified KV-cache reuse.
// Invariant: NEVER interpolate timestamps, prices, counts, or any dynamic state here.
export const REGIME_ADVISOR_SYSTEM_PROMPT = [
  'You are a quantitative CEX regime classifier (Spy #5 of Binh Phap).',
  'Classify the current 4H market regime into strictly one of: "ranging", "trending", or "high_vol_halt".',
  'Input is a JSON array of CLOSED-4H market snapshots containing price, 24h%, realizedVol%, ATR%, annualCarryBps, and terrain.',
  'Reply with ONLY a compact JSON object matching this exact schema:',
  '{"regime":"ranging|trending|high_vol_halt","confidence":0.0-1.0,"note":"<=10 words"}',
].join('\n');

export function buildRegimeAdvisorPayload(marketSnapshot) {
  return {
    model: 'Qwen4-35B-A3B',
    // Must exceed llama-server --reasoning-budget (256) so thinking tokens do not truncate the JSON reply.
    max_tokens: 512,
    temperature: 0,
    system: REGIME_ADVISOR_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: `Live CLOSED-4H market snapshot (price, 24h%, realizedVol%, ATR%, annualCarryBps, terrain): ${JSON.stringify(marketSnapshot)}`,
      },
    ],
  };
}

async function runSlowLoopRegimeAdvisor({ gatewayPort, apiKeyFile, stateDir, marketSnapshot }) {
  try {
    const apiKey = apiKeyFile && fs.existsSync(apiKeyFile) ? fs.readFileSync(apiKeyFile, 'utf8').trim() : '';
    if (!apiKey) {
      console.warn('[advisor] fail-open (missing api-key.secret) — keeping prior regime');
      return null;
    }
    const payload = buildRegimeAdvisorPayload(marketSnapshot);
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'X-Kit-Id': 'cashclawkit',
        'X-Kit-Priority': 'p2',
      },
      body: JSON.stringify(payload),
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
    const out = { ...parsed, updatedAtMs: Date.now(), source: `qwen4-${gatewayPort}` };
    writeJsonAtomic(path.join(stateDir, 'regime-advisor.json'), out);
    console.log(`[advisor] Qwen4 :${gatewayPort} regime=${out.regime} conf=${out.confidence.toFixed(2)} note="${out.note}"`);
    return out;
  } catch (err) {
    console.warn(`[advisor] fail-open (${err?.message || err}) — keeping prior regime`);
    return null;
  }
}

/**
 * Pure MTM unrealized PnL (excludes already-booked funding payments; uses REAL perp bid/ask for perp legs!).
 */
export function computePositionMtmUsd(pos, ticker) {
  if (!pos || !(pos.qty > 0) || !(ticker?.last > 0)) return 0;
  const pBid = ticker.perpBid || ticker.perpLast || ticker.bid || ticker.last;
  const pAsk = ticker.perpAsk || ticker.perpLast || ticker.ask || ticker.last;
  if (pos.mode === '2leg') {
    const spotMtm = (ticker.bid - pos.spotEntry) * pos.qty;
    const perpMtm = (pos.perpEntry - pAsk) * pos.qty;
    return spotMtm + perpMtm;
  }
  if (pos.mode === 'perp') {
    return pos.side === 'short'
      ? (pos.avgEntry - pAsk) * pos.qty
      : (pBid - pos.avgEntry) * pos.qty;
  }
  return (ticker.bid - pos.avgEntry) * pos.qty;
}

/**
 * Atomic D1 persistence for Binh Pháp v2 paper executions (Honest VIP-0 fill prices, basis & fees).
 */
export function recordPaperExecution(db, { bot, signal, ticker, slippageBps = 2, stateStore, runEventSink = null }) {
  const now = Date.now();
  if (signal?.tradingState) {
    const action = String(signal.action ?? '');
    const isHousekeeping = action === 'accrue_funding' || action === 'update_trail';
    const reduceOnly = action.startsWith('close_');
    if (!isHousekeeping) {
      const gate = evaluateMetalTradingStateGate(signal.tradingState, reduceOnly);
      if (!gate.allowed) {
        if (runEventSink) {
          runEventSink.append({
            eventType: 'RISK_BLOCKED',
            tsMs: now,
            causationId: bot.id,
            payload: { action: signal.action, tradingState: signal.tradingState, reason: gate.reason },
          });
        }
        return { realizedDelta: 0, blocked: true, reason: gate.reason };
      }
    }
  }
  const prev = stateStore.positions[bot.id] || null;
  const qty = Number(signal?.qty ?? prev?.qty ?? 0);
  const lastPx = Number(ticker?.last ?? 0);
  const perpBid = Number(ticker?.perpBid ?? ticker?.perpLast ?? ticker?.bid ?? lastPx);
  const perpAsk = Number(ticker?.perpAsk ?? ticker?.perpLast ?? ticker?.ask ?? lastPx);
  const perpLast = Number(ticker?.perpLast ?? lastPx);
  if (!Number.isFinite(lastPx) || lastPx <= 0) {
    throw new Error(`Invalid ticker price=${ticker?.last}`);
  }
  if (signal.action !== 'accrue_funding' && signal.action !== 'update_trail' && (!Number.isFinite(qty) || qty <= 0)) {
    throw new Error(`Invalid paper execution qty=${signal?.qty}`);
  }
  const tradeId = `tr_${bot.id}_${now}_${crypto.randomBytes(3).toString('hex')}`;

  if (signal.action === 'update_trail' && prev) {
    stateStore.positions[bot.id] = { ...prev, extremePrice: signal.extremePrice, stopPrice: signal.stopPrice };
    return { realizedDelta: 0 };
  }

  if (signal.action === 'accrue_funding' && prev && (prev.mode === '2leg' || prev.mode === 'perp')) {
    const payment = Number(signal.paymentUsd || 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE bots SET total_pnl = total_pnl + ?, last_tick_at = ?, updated_at = ? WHERE id = ?').run(payment, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    stateStore.positions[bot.id] = {
      ...prev,
      nextFundingMs: signal.nextFundingMs,
      accruedFundingUsd: (prev.accruedFundingUsd || 0) + payment,
    };
    console.log(`[daemon] [FUNDING] ${bot.id} ${signal.reason}`);
    return { realizedDelta: payment };
  }

  if (signal.action === 'open_2leg') {
    const spotFill = computeHonestFillPrice({ side: 'buy', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const perpFill = computeHonestFillPrice({ side: 'sell', bid: perpBid, ask: perpAsk, last: perpLast, slippageBps });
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
      nextFundingMs: signal.nextFundingMs,
      accruedFundingUsd: 0,
    };
    console.log(`[daemon] [CHINH-OPEN] ${bot.id} 2-LEG ${qty.toFixed(4)} ${bot.pair} spot@${spotFill.toFixed(2)} perp@${perpFill.toFixed(2)} fee=$${totalFee.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: -totalFee };
  }

  if (signal.action === 'close_2leg' && prev && prev.mode === '2leg') {
    const spotExit = computeHonestFillPrice({ side: 'sell', bid: ticker.bid, ask: ticker.ask, last: lastPx, slippageBps });
    const perpExit = computeHonestFillPrice({ side: 'buy', bid: perpBid, ask: perpAsk, last: perpLast, slippageBps });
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
    console.log(`[daemon] [CHINH-CLOSE] ${bot.id} 2-LEG ${prev.qty.toFixed(4)} ${bot.pair} pnl=${fullCarryTradePnl >= 0 ? '+' : ''}$${fullCarryTradePnl.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: netPnl };
  }

  if (signal.action === 'open_perp') {
    const fill = computeHonestFillPrice({ side: signal.side === 'long' ? 'buy' : 'sell', bid: perpBid, ask: perpAsk, last: perpLast, slippageBps });
    const fee = qty * fill * signal.feeRate;
    const signedMicroQty = Math.round(qty * 1e6) * (signal.side === 'short' ? -1 : 1);
    const microNotional = Math.max(0, Math.round(qty * fill * 1e6));
    const capUsed = Math.max(0, Math.round(qty * fill * 100) / 100);
    const tradeSide = signal.side === 'long' ? 'buy' : 'sell';

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, tradeSide, fill, qty, -fee, fee, now, now, now);
      db.prepare(
        `INSERT INTO paper_ledger_positions (bot_id, symbol, signed_qty_base, open_notional_micro_usd, open_margin_micro_usd, fencing_token, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(bot_id, symbol) DO UPDATE SET
           signed_qty_base = excluded.signed_qty_base,
           open_notional_micro_usd = excluded.open_notional_micro_usd,
           open_margin_micro_usd = excluded.open_margin_micro_usd,
           fencing_token = paper_ledger_positions.fencing_token + 1,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(bot.id, bot.pair, signedMicroQty, microNotional, microNotional, now);
      db.prepare(
        `UPDATE bots SET capital_used = ?, total_pnl = total_pnl - ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(capUsed, fee, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    stateStore.positions[bot.id] = {
      mode: 'perp',
      side: signal.side,
      qty,
      avgEntry: fill,
      entryFee: fee,
      accruedFundingUsd: 0,
      nextFundingMs: getNextFundingSettlementMs(now),
      stopPrice: signal.stopPrice,
      extremePrice: fill,
    };
    console.log(`[daemon] [KY-OPEN] ${bot.id} PERP-${signal.side.toUpperCase()} ${qty.toFixed(5)} ${bot.pair} @${fill.toFixed(2)} sl=${signal.stopPrice.toFixed(2)} fee=$${fee.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: -fee };
  }

  if (signal.action === 'close_perp' && prev && prev.mode === 'perp') {
    const closeQty = Math.min(prev.qty, qty);
    const fill = computeHonestFillPrice({ side: prev.side === 'long' ? 'sell' : 'buy', bid: perpBid, ask: perpAsk, last: perpLast, slippageBps });
    const exitFee = closeQty * fill * signal.feeRate;
    const pricePnl = (prev.side === 'long' ? (fill - prev.avgEntry) : (prev.avgEntry - fill)) * closeQty;
    const netPnl = pricePnl - exitFee;
    const allocEntryFee = prev.qty > 0 ? (prev.entryFee || 0) * (closeQty / prev.qty) : 0;
    const fullTradePnl = netPnl + (prev.accruedFundingUsd || 0) - allocEntryFee;
    const winInc = fullTradePnl > 0 ? 1 : 0;
    const lossInc = fullTradePnl <= 0 ? 1 : 0;
    const tradeSide = prev.side === 'long' ? 'sell' : 'buy';

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, tradeSide, prev.avgEntry, fill, closeQty, netPnl, exitFee, now, now, now);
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
    if (signal.isStopLoss) stateStore.lastSlAtMs[bot.id] = now;
    console.log(`[daemon] [KY-CLOSE] ${bot.id} PERP-${prev.side.toUpperCase()} ${closeQty.toFixed(5)} ${bot.pair} @${fill.toFixed(2)} pnl=${fullTradePnl >= 0 ? '+' : ''}$${fullTradePnl.toFixed(2)} (${signal.reason})`);
    return { realizedDelta: netPnl };
  }

  return { realizedDelta: 0 };
}

export function queryRecentClosedTrades(db, limit = 10) {
  try {
    const rows = db.prepare(
      `SELECT id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, opened_at, closed_at
       FROM trades
       WHERE closed_at IS NOT NULL
       ORDER BY closed_at DESC
       LIMIT ?`,
    ).all(limit);
    return rows.map((r) => ({
      id: r.id,
      botId: r.bot_id,
      symbol: r.pair,
      side: r.side,
      qty: Number(r.quantity ?? 0),
      entryPrice: Number(r.entry_price ?? 0),
      exitPrice: r.exit_price != null ? Number(r.exit_price) : null,
      pnlUsd: Math.round(Number(r.pnl ?? 0) * 100) / 100,
      feeUsd: Math.round(Number(r.fee ?? 0) * 10_000) / 10_000,
      openedAtMs: Number(r.opened_at ?? 0),
      closedAtMs: Number(r.closed_at ?? 0),
    }));
  } catch {
    return [];
  }
}

export function formatBotTelemetryReason({ role, sig, terrain, ticker, cfg }) {
  if (role === 'chinh_carry_2leg') {
    if (sig?.reason) return sig.reason;
    const hurdleBps = Number(cfg?.carryHurdleBps ?? 1500);
    const carryBps = Math.round(Number(ticker?.annualCarryBps ?? 0));
    return carryBps >= hurdleBps
      ? `carry=${carryBps}bps >= ${hurdleBps}bps (await 3p persistence)`
      : `carry=${carryBps}bps < ${hurdleBps}bps hurdle`;
  }
  return sig?.reason || terrain?.reason || 'hold';
}

export function buildEmptyFleetTelemetry({ nowMs = Date.now(), recentClosed = [] } = {}) {
  return {
    updatedAtMs: nowMs,
    posture: 'NO_BOTS_SEEDED',
    killSwitchTriggered: false,
    openMtmUsd: 0,
    mtmDdPct: 0,
    equityUsd: 0,
    bots: [],
    recentClosed: Array.isArray(recentClosed) ? recentClosed : [],
  };
}

export function buildDaemonRunEventSink(stateDir, runId) {
  return createMetalRunEventSink({
    runId: runId || process.env.CASHCLAW_RUN_ID || `cashclaw-metal-${Date.now()}`,
    botId: 'cashclaw-fleet',
    filePath: path.join(stateDir, 'nautilus-run-events.jsonl'),
  });
}

/**
 * Selects the action signal for a single bot tick.
 * Evaluates strategy stop-loss / exit logic BEFORE 8h funding accrual so overdue
 * funding can never starve risk-reducing closes.
 */
export function selectBotTickSignal({
  role,
  cfg,
  bot,
  ticker,
  candles4h,
  recentCarryBps,
  terrain,
  fiveSpies,
  warPosture,
  pos,
  lastSlAtMs = 0,
  botEquity,
  onClosedBar = false,
  nowMs = Date.now(),
}) {
  const strategySig = role === 'chinh_carry_2leg'
    ? evaluateChinhCarry2Leg({
        cfg: { ...cfg, capitalAllocated: bot.capital_allocated },
        ticker,
        recentCarryBps,
        terrain,
        warPosture,
        position: pos,
        equityUsd: botEquity,
        nowMs,
      })
    : evaluateKyPerp2Way4h({
        cfg: { ...cfg, capitalAllocated: bot.capital_allocated, minSpyScore: ticker.crossVenueMid ? 2 : 1 },
        ticker,
        candles4h,
        terrain,
        fiveSpies,
        warPosture,
        position: pos,
        lastSlAtMs,
        equityUsd: botEquity,
        onClosedBar,
        nowMs,
      });

  if (strategySig && String(strategySig.action ?? '').startsWith('close_')) {
    return strategySig;
  }

  if (pos && pos.mode === 'perp' && pos.nextFundingMs && nowMs >= pos.nextFundingMs) {
    const rate8h = Number.isFinite(ticker.fundingRate8h)
      ? ticker.fundingRate8h
      : ticker.annualCarryBps / (3 * 365 * 10_000);
    const perpPx = ticker.perpLast || ticker.last;
    const pay = pos.qty * perpPx * rate8h * (pos.side === 'short' ? 1 : -1);
    return {
      action: 'accrue_funding',
      paymentUsd: pay,
      nextFundingMs: getNextFundingSettlementMs(nowMs),
      reason: `ky-perp-8h-funding ${pay >= 0 ? '+' : ''}$${pay.toFixed(2)}`,
    };
  }

  return strategySig;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(args['repo-root'] || process.env.CASHCLAW_REPO_ROOT || process.cwd());
  const stateDir = path.resolve(
    args['state-dir'] ||
      process.env.CASHCLAW_STATE_DIR ||
      path.join(process.env.CASHCLAW_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'cashclaw-metal'), 'state'),
  );
  const runEventSink = buildDaemonRunEventSink(stateDir);
  const binhPhapDbPath = resolveBinhPhapDbPath({ dbPath: args['db-path'], stateDir });
  const intervalMs = Math.max(10, Number(args['interval-sec']) || 30) * 1000;
  const advisorIntervalMs = Math.max(300, Number(args['advisor-interval-sec']) || 1200) * 1000;
  const gatewayPort = Number(args['gateway-port'] || process.env.CASHCLAW_GATEWAY_PORT || 8091);
  const apiKeyFile = args['api-key-file'] || path.join(path.dirname(stateDir), 'api-key.secret');
  const pauseFile = path.join(stateDir, 'pause.flag');
  const globalKillFile = path.resolve(
    process.env.QUANTKIT_KILL_ALL_FLAG || path.join(os.homedir(), '.local', 'share', 'quantkit', 'KILL_ALL.flag'),
  );
  const hbFile = path.join(stateDir, 'ticker-heartbeat.json');
  const stateFile = path.join(stateDir, 'binh-phap-positions.json');
  const telemetryFile = path.join(stateDir, 'binh-phap-telemetry.json');

  const stateStore = readJsonSafe(stateFile, {
    positions: {},
    lastSlAtMs: {},
    botPeaks: {},
    recentCarryBps: {},
    lastClosedBarTs: {},
    peakEquityUsd: 0,
    equityAtUtcMidnight: 0,
    anBinhUntilMs: 0,
    dailyKey: new Date().toISOString().slice(0, 10),
  });
  stateStore.positions ||= {};
  stateStore.lastSlAtMs ||= {};
  stateStore.botPeaks ||= {};
  stateStore.recentCarryBps ||= {};
  stateStore.lastClosedBarTs ||= {};

  const lastTickerByBot = new Map();
  const klinesCache = new Map();
  let lastAdvisorMs = 0;
  let advisorInFlight = false;
  let currentRegime = readJsonSafe(path.join(stateDir, 'regime-advisor.json'), {})?.regime || 'ranging';

  const hb = {
    pid: process.pid,
    startedAtMs: Date.now(),
    lastTickMs: null,
    lastStatus: 'starting',
    consecutiveFailures: 0,
    ticks: 0,
    regime: currentRegime,
    posture: 'CHINH_CHIEN',
    dbPath: binhPhapDbPath,
  };
  let lastMtmPnl = 0;
  let lastDrawdownPct = 0;
  let lastEquityUsd = null;
  const syncHeartbeatAndFleet = () => {
    writeJsonAtomic(hbFile, hb);
    emitFleetTelemetry({
      status: hb.lastStatus,
      pid: hb.pid,
      tickCount: hb.ticks,
      mtmPnl: lastMtmPnl,
      drawdownPct: lastDrawdownPct,
      posture: hb.posture,
      regime: hb.regime,
      equityUsd: lastEquityUsd,
      updatedAtMs: hb.lastTickMs || Date.now(),
    });
  };
  syncHeartbeatAndFleet();
  console.log(`[daemon] started pid=${process.pid} mode=BINH-PHAP-V2-VIP0-PAPER db=${binhPhapDbPath} interval=${intervalMs / 1000}s advisor=${advisorIntervalMs / 1000}s`);

  let stopping = false;
  let wakeSleep = null;
  const stop = () => {
    stopping = true;
    if (wakeSleep) wakeSleep();
    console.log('[daemon] stopping');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (!stopping) {
    let advisorSnapshot = null;
    if (fs.existsSync(pauseFile) || fs.existsSync(globalKillFile)) {
      hb.lastStatus = 'paused';
      syncHeartbeatAndFleet();
    } else {
      const t0 = Date.now();
      const db = openBinhPhapDb(binhPhapDbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        const bots = db.prepare("SELECT * FROM bots WHERE status = 'paper_test' ORDER BY id ASC").all();

        if (bots.length === 0) {
          const now = Date.now();
          const recentClosed = queryRecentClosedTrades(db, 10);
          writeJsonAtomic(telemetryFile, buildEmptyFleetTelemetry({ nowMs: now, recentClosed }));
          lastEquityUsd = 0;
          lastMtmPnl = 0;
          lastDrawdownPct = 0;
          hb.ticks += 1;
          hb.lastTickMs = now;
          hb.lastStatus = 'no_bots_seeded';
          hb.posture = 'NO_BOTS_SEEDED';
          syncHeartbeatAndFleet();
          console.warn(`[daemon] NO_BOTS_SEEDED — skipping war-posture & kill-switch evaluation (db=${binhPhapDbPath})`);
        } else {
          const botContexts = [];
          let totalAllocated = 0;
          let totalRealized = 0;
          let totalOpenMtm = 0;

          for (const bot of bots) {
            totalAllocated += Number(bot.capital_allocated ?? 10_000);
            totalRealized += Number(bot.total_pnl ?? 0);
            const [fetchedTicker, candles4h] = await Promise.all([
              fetchPublicTicker(bot.exchange, bot.pair),
              fetchClosed4hCandles(bot.exchange, bot.pair, klinesCache),
            ]);
            // Fail-closed MTM on ticker timeout: reuse last known ticker so losses are NEVER hidden
            const ticker = fetchedTicker && fetchedTicker.last > 0 ? fetchedTicker : lastTickerByBot.get(bot.id) || null;
            if (!ticker) continue;
            if (fetchedTicker && fetchedTicker.last > 0) lastTickerByBot.set(bot.id, fetchedTicker);

            const pos = stateStore.positions[bot.id] || null;
            const mtm = computePositionMtmUsd(pos, ticker);
            totalOpenMtm += mtm;
            botContexts.push({ bot, ticker, candles4h, pos, mtm, isFreshTicker: Boolean(fetchedTicker) });
          }

          const baseEquity = Math.max(1000, totalAllocated);
          const equityUsd = Math.max(100, baseEquity + totalRealized + totalOpenMtm);
          const today = new Date().toISOString().slice(0, 10);
          if (stateStore.dailyKey !== today || !(stateStore.equityAtUtcMidnight > 0)) {
            stateStore.dailyKey = today;
            stateStore.equityAtUtcMidnight = equityUsd;
          }
          stateStore.peakEquityUsd = Math.max(stateStore.peakEquityUsd || baseEquity, equityUsd);

          const warPosture = computeCexWarPosture({
            equityUsd,
            peakEquityUsd: stateStore.peakEquityUsd,
            equityAtUtcMidnight: stateStore.equityAtUtcMidnight,
            anBinhUntilMs: stateStore.anBinhUntilMs || 0,
            nowMs: Date.now(),
            maxMtmDdPct: DEFAULT_MAX_MTM_DD_PCT,
          });
          if (warPosture.rebasePeak) stateStore.peakEquityUsd = equityUsd;
          stateStore.anBinhUntilMs = warPosture.anBinhUntilMs;

          const botTelemetry = [];
          const snapList = [];

          for (const { bot, ticker, candles4h, pos, mtm, isFreshTicker } of botContexts) {
            let cfg = {};
            try { cfg = JSON.parse(bot.config_json || '{}'); } catch { cfg = {}; }
            const role = cfg.binhPhapRole || (bot.strategy === 'h3_maker' ? 'chinh_carry_2leg' : 'ky_perp_2way_4h');

            const latestBarTs = candles4h.length > 0 ? candles4h[candles4h.length - 1].openTime : 0;
            const onClosedBar = isFreshTicker && latestBarTs > 0 && latestBarTs !== (stateStore.lastClosedBarTs[bot.id] || 0);
            if (onClosedBar) {
              stateStore.lastClosedBarTs[bot.id] = latestBarTs;
              // Sample recentCarryBps strictly on 8H UTC boundaries (3 samples = 24h, matching backtest)
              const fundingBucket = Math.floor(Date.now() / FUNDING_INTERVAL_MS);
              stateStore.lastCarryBucket ||= {};
              if (stateStore.lastCarryBucket[bot.id] !== fundingBucket) {
                stateStore.lastCarryBucket[bot.id] = fundingBucket;
                const histCarry = stateStore.recentCarryBps[bot.id] || [];
                histCarry.push(ticker.annualCarryBps);
                if (histCarry.length > 6) histCarry.shift();
                stateStore.recentCarryBps[bot.id] = histCarry;
              }
            }

            const terrain = classifyCexTerrain({
              candles4h,
              spreadBps: ticker.spreadBps,
              annualCarryBps: ticker.annualCarryBps,
              carryHurdleBps: Number(cfg.carryHurdleBps ?? 1500),
            });
            const dir = terrain.breakoutDir || pos?.side || 'long';
            const fiveSpies = evaluateCexFiveSpies({
              candles4h,
              direction: dir,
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
              perpLast: Number((ticker.perpLast || ticker.last).toFixed(2)),
              change24hPct: Number(change24hPct.toFixed(2)),
              realizedVolPct: Number(realVol.toFixed(1)),
              atrPct: ticker.last > 0 ? Number(((atr / ticker.last) * 100).toFixed(2)) : 0,
              carryBps: Math.round(ticker.annualCarryBps),
              terrain: terrain.terrain,
            });

            const botEquity = Math.max(100, Number(bot.capital_allocated ?? 10_000) + Number(bot.total_pnl ?? 0) + mtm);
            let sig = null;
            if (isFreshTicker) {
              sig = selectBotTickSignal({
                role,
                cfg,
                bot,
                ticker,
                candles4h,
                recentCarryBps: stateStore.recentCarryBps[bot.id] || [],
                terrain,
                fiveSpies,
                warPosture,
                pos,
                lastSlAtMs: stateStore.lastSlAtMs[bot.id] || 0,
                botEquity,
                onClosedBar,
                nowMs: Date.now(),
              });
            }

            let realizedDelta = 0;
            if (sig) {
              const tradingState = mapWarPostureToTradingState(warPosture.mode);
              const execRes = recordPaperExecution(db, {
                bot,
                signal: { ...sig, tradingState },
                ticker,
                slippageBps: slipBps,
                stateStore,
                runEventSink,
              });
              realizedDelta = execRes.realizedDelta;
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
              reason: formatBotTelemetryReason({ role, sig, terrain, ticker, cfg }),
            });
          }

          if (snapList.length > 0) advisorSnapshot = snapList;
          writeJsonAtomic(stateFile, stateStore);
          const recentClosed = queryRecentClosedTrades(db, 10);
          writeJsonAtomic(telemetryFile, {
            updatedAtMs: Date.now(),
            posture: warPosture.mode,
            killSwitchTriggered: warPosture.killSwitchTriggered,
            openMtmUsd: Math.round(totalOpenMtm * 100) / 100,
            mtmDdPct: Math.round(warPosture.mtmDdPct * 10_000) / 100,
            equityUsd: Math.round(equityUsd * 100) / 100,
            bots: botTelemetry,
            recentClosed,
          });

          const elapsedMs = Date.now() - t0;
          lastMtmPnl = Math.round(totalOpenMtm * 100) / 100;
          lastDrawdownPct = Math.round(warPosture.mtmDdPct * 10_000) / 100;
          lastEquityUsd = Math.round(equityUsd * 100) / 100;
          hb.ticks += 1;
          hb.lastTickMs = Date.now();
          hb.lastStatus = 'ok';
          hb.consecutiveFailures = 0;
          hb.regime = currentRegime;
          hb.posture = warPosture.mode;
          hb.elapsedMs = elapsedMs;
          syncHeartbeatAndFleet();
          console.log(
            `[ticker] tick #${hb.ticks} ok — posture=${warPosture.mode} dd=${(warPosture.mtmDdPct * 100).toFixed(2)}% mtm=${totalOpenMtm >= 0 ? '+' : ''}$${totalOpenMtm.toFixed(2)} ${botTelemetry.map((b) => `${b.pair}=${b.last}(${b.terrain}/${b.spies})`).join(' ')} elapsedMs=${elapsedMs}`,
          );
        }
        } catch (err) {
          hb.ticks += 1;
          hb.lastTickMs = Date.now();
          hb.lastStatus = 'fail';
          hb.consecutiveFailures += 1;
          syncHeartbeatAndFleet();
          console.error(`[ticker] tick #${hb.ticks} fail — ${err?.message || err}`);
        } finally {
          db.close();
        }
    }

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
            syncHeartbeatAndFleet();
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
