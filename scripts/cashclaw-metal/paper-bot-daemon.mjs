#!/usr/bin/env node
/**
 * paper-bot-daemon.mjs — Continuous 24/7 CashClaw Paper Trading Daemon (ADR-001, $0 real money).
 *
 * Replaces the one-shot `cron-tick.ts` queue drainer with a real deterministic CEX paper engine:
 *   - Reads `paper_test` bots from local Miniflare D1 SQLite (`node:sqlite`)
 *   - Fetches live public spot + perp funding tickers from Binance / OKX (cross-venue fallback)
 *   - Runs 4 deterministic strategies (`h3_maker`, `mean_reversion`, `grid`, `volatility_dca`)
 *     on a 30s cadence (no 1s setInterval spam), persisting real trades & positions to D1
 *   - Slow-Loop Qwen4 `:8093` Regime Advisor every 20m (fail-open, P2 priority, zero hot-path drag)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const MAKER_FEE = 0.0004;
const TAKER_FEE = 0.001;
const VALID_REGIMES = new Set(['ranging', 'trending', 'high_vol_halt']);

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
  const perp = perpRes.status === 'fulfilled' ? perpRes.value : null;
  const fundingRate8h = Number(perp?.lastFundingRate ?? 0);
  const markPrice = Number(perp?.markPrice ?? last);
  const basisBps = last > 0 && markPrice > 0 ? ((markPrice - last) / last) * 10_000 : 0;
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;
  return { venue: 'binance', pair, bid, ask, last, annualCarryBps, basisBps, ts: Date.now() };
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
  const fRow = fundRes.status === 'fulfilled' ? fundRes.value?.data?.[0] : null;
  const fundingRate8h = Number(fRow?.fundingRate ?? 0);
  const annualCarryBps = Number.isFinite(fundingRate8h) ? fundingRate8h * 3 * 365 * 10_000 : 0;
  return { venue: 'okx', pair, bid: bid || last, ask: ask || last, last, annualCarryBps, basisBps: 0, ts: Date.now() };
}

export async function fetchPublicTicker(exchange, pair) {
  const primary = exchange === 'okx' ? fetchOkxTicker : fetchBinanceTicker;
  const fallback = exchange === 'okx' ? fetchBinanceTicker : fetchOkxTicker;
  return (await primary(pair)) || (await fallback(pair));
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
      'You are a quantitative CEX regime classifier. Classify the current market regime into strictly one of: "ranging", "trending", or "high_vol_halt".',
      `Live market snapshot: ${JSON.stringify(marketSnapshot)}`,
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

export function evaluateBotSignal({ bot, cfg, ticker, history, position, regime }) {
  const price = ticker.last;
  const haltDirectional = regime === 'high_vol_halt';

  if (bot.strategy === 'h3_maker') {
    const minCarry = Number(cfg.minAnnualCarryBps ?? 50);
    const targetUsd = Number(cfg.positionUsd ?? 1200);
    if (!position && ticker.annualCarryBps >= minCarry) {
      return { action: 'buy', qty: targetUsd / price, feeRate: MAKER_FEE, reason: `h3-carry +${ticker.annualCarryBps.toFixed(0)}bps` };
    }
    if (position && ticker.annualCarryBps < -50) {
      return { action: 'sell', qty: position.qty, feeRate: MAKER_FEE, reason: `h3-carry-exit ${ticker.annualCarryBps.toFixed(0)}bps` };
    }
    return null;
  }

  if (bot.strategy === 'mean_reversion') {
    const win = Math.max(4, Number(cfg.window ?? 6));
    const entryZ = Number(cfg.entryZ ?? 0.75);
    const tp = Number(cfg.takeProfitPct ?? 0.0025);
    const sl = Number(cfg.stopLossPct ?? 0.004);
    const orderUsd = Number(cfg.orderUsd ?? 1000);
    if (position) {
      const ret = (price - position.avgEntry) / position.avgEntry;
      if (ret >= tp) return { action: 'sell', qty: position.qty, feeRate: MAKER_FEE, reason: `mr-tp +${(ret * 100).toFixed(2)}%` };
      if (ret <= -sl) return { action: 'sell', qty: position.qty, feeRate: TAKER_FEE, reason: `mr-sl ${(ret * 100).toFixed(2)}%` };
      return null;
    }
    if (haltDirectional || history.length < win) return null;
    const slice = history.slice(-win);
    const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
    const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / slice.length;
    const std = Math.sqrt(variance);
    const z = std > 1e-9 ? (price - mean) / std : 0;
    if (z <= -entryZ) {
      return { action: 'buy', qty: orderUsd / price, feeRate: MAKER_FEE, reason: `mr-entry z=${z.toFixed(2)}` };
    }
    return null;
  }

  if (bot.strategy === 'grid') {
    const stepPct = Number(cfg.stepPct ?? 0.0012);
    const orderUsd = Number(cfg.orderUsd ?? 800);
    const anchor = history[0] || price;
    if (!position && !haltDirectional) {
      // Seed initial grid inventory at anchor on first tick so grid can capture oscillation
      if (history.length <= 2 || price <= anchor * (1 - stepPct)) {
        return { action: 'buy', qty: orderUsd / price, feeRate: MAKER_FEE, reason: `grid-buy @${price.toFixed(2)}` };
      }
      return null;
    }
    if (position) {
      const ret = (price - position.avgEntry) / position.avgEntry;
      if (ret >= stepPct) {
        return { action: 'sell', qty: position.qty, feeRate: MAKER_FEE, reason: `grid-tp +${(ret * 100).toFixed(2)}%` };
      }
      if (!haltDirectional && ret <= -stepPct * 2 && position.adds < Number(cfg.maxLevels ?? 5)) {
        return { action: 'buy', qty: orderUsd / price, feeRate: MAKER_FEE, reason: `grid-add ${(ret * 100).toFixed(2)}%` };
      }
    }
    return null;
  }

  if (bot.strategy === 'volatility_dca') {
    const dipPct = Number(cfg.dipPct ?? 0.0012);
    const tp = Number(cfg.takeProfitPct ?? 0.0025);
    const orderUsd = Number(cfg.orderUsd ?? 900);
    const maxAdds = Number(cfg.maxAdds ?? 4);
    if (!position && !haltDirectional) {
      if (history.length <= 2 || (history.length >= 3 && price <= Math.max(...history.slice(-5)) * (1 - dipPct))) {
        return { action: 'buy', qty: orderUsd / price, feeRate: MAKER_FEE, reason: `dca-init @${price.toFixed(2)}` };
      }
      return null;
    }
    if (position) {
      const ret = (price - position.avgEntry) / position.avgEntry;
      if (ret >= tp) return { action: 'sell', qty: position.qty, feeRate: MAKER_FEE, reason: `dca-tp +${(ret * 100).toFixed(2)}%` };
      if (!haltDirectional && ret <= -dipPct && position.adds < maxAdds) {
        return { action: 'buy', qty: orderUsd / price, feeRate: MAKER_FEE, reason: `dca-add #${position.adds + 1}` };
      }
    }
    return null;
  }

  return null;
}

export function recordPaperExecution(db, { bot, signal, price, positionMap }) {
  const now = Date.now();
  const prev = positionMap.get(bot.id) || null;
  const qty = Number(signal?.qty);
  const px = Number(price);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(px) || px <= 0) {
    throw new Error(`Invalid paper execution qty=${signal?.qty} price=${price}`);
  }
  const notional = qty * px;
  const feeRate = Number.isFinite(Number(signal?.feeRate)) ? Number(signal.feeRate) : MAKER_FEE;
  const fee = notional * feeRate;
  const tradeId = `tr_${bot.id}_${now}_${crypto.randomBytes(3).toString('hex')}`;

  if (signal.action === 'buy') {
    const newQty = (prev?.qty ?? 0) + qty;
    const newCost = (prev ? prev.qty * prev.avgEntry : 0) + notional;
    const avgEntry = newQty > 0 ? newCost / newQty : px;
    const nextPos = { qty: newQty, avgEntry, adds: (prev?.adds ?? 0) + 1 };
    const microQty = Math.round(newQty * 1e6);
    const microNotional = Math.max(0, Math.round(newQty * px * 1e6));
    const capitalUsed = Math.max(0, Math.round(newQty * avgEntry * 100) / 100);

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'buy', ?, NULL, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, px, qty, -fee, fee, now, now, now);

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
      ).run(capitalUsed, fee, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    positionMap.set(bot.id, nextPos);
    console.log(`[daemon] [ENTRY] ${bot.id} BUY ${qty.toFixed(5)} ${bot.pair} @${px.toFixed(2)} fee=$${fee.toFixed(3)} (${signal.reason})`);
  } else if (signal.action === 'sell' && prev) {
    const sellQty = Math.min(prev.qty, qty);
    const sellFee = sellQty * px * feeRate;
    const grossPnl = (px - prev.avgEntry) * sellQty;
    const netPnl = grossPnl - sellFee;
    const remQty = Math.max(0, prev.qty - sellQty);
    const microQty = Math.round(remQty * 1e6);
    const microNotional = Math.max(0, Math.round(remQty * px * 1e6));
    const capitalUsed = Math.max(0, Math.round(remQty * prev.avgEntry * 100) / 100);
    const winInc = netPnl > 0 ? 1 : 0;
    const lossInc = netPnl <= 0 ? 1 : 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO trades (id, bot_id, pair, side, entry_price, exit_price, quantity, pnl, fee, status, opened_at, closed_at, created_at)
         VALUES (?, ?, ?, 'sell', ?, ?, ?, ?, ?, 'filled', ?, ?, ?)`,
      ).run(tradeId, bot.id, bot.pair, prev.avgEntry, px, sellQty, netPnl, sellFee, now, now, now);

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
        `UPDATE bots SET capital_used = ?, total_pnl = total_pnl + ?, win_count = win_count + ?, loss_count = loss_count + ?, total_trades = total_trades + 1, last_order_at = ?, last_tick_at = ?, updated_at = ? WHERE id = ?`,
      ).run(capitalUsed, netPnl, winInc, lossInc, now, now, now, bot.id);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    if (remQty <= 1e-8) {
      positionMap.delete(bot.id);
    } else {
      positionMap.set(bot.id, { ...prev, qty: remQty });
    }
    console.log(`[daemon] [EXIT] ${bot.id} SELL ${sellQty.toFixed(5)} ${bot.pair} @${px.toFixed(2)} pnl=${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)} (${signal.reason})`);
  }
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

  const hb = {
    pid: process.pid,
    startedAtMs: Date.now(),
    lastTickMs: null,
    lastStatus: 'starting',
    consecutiveFailures: 0,
    ticks: 0,
    regime: 'ranging',
  };
  writeJsonAtomic(hbFile, hb);
  console.log(`[daemon] started pid=${process.pid} mode=100%-paper repo=${repoRoot} interval=${intervalMs / 1000}s advisor=${advisorIntervalMs / 1000}s`);

  let stopping = false;
  let wakeSleep = null;
  const stop = () => {
    stopping = true;
    if (wakeSleep) wakeSleep();
    console.log('[daemon] stopping');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const priceHistory = new Map();
  const positionMap = new Map();
  let hydrated = false;
  let lastAdvisorMs = 0;
  let advisorInFlight = false;
  let currentRegime = 'ranging';

  while (!stopping) {
    let latestTickersForAdvisor = null;
    if (fs.existsSync(pauseFile)) {
      hb.lastStatus = 'paused';
      writeJsonAtomic(hbFile, hb);
    } else {
      const t0 = Date.now();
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
          // Hydrate existing open positions from D1 once successfully
          if (!hydrated) {
            const openPos = db.prepare('SELECT bot_id, symbol, signed_qty_base, open_notional_micro_usd FROM paper_ledger_positions WHERE ABS(signed_qty_base) > 0').all();
            for (const p of openPos) {
              const qty = Number(p.signed_qty_base) / 1e6;
              const avgEntry = qty > 0 ? (Number(p.open_notional_micro_usd) / 1e6) / qty : 0;
              if (qty > 0 && avgEntry > 0) positionMap.set(p.bot_id, { qty, avgEntry, adds: 1 });
            }
            hydrated = true;
          }

          const latestTickers = [];
          for (const bot of bots) {
            const ticker = await fetchPublicTicker(bot.exchange, bot.pair);
            if (!ticker || !(ticker.last > 0)) {
              console.warn(`[daemon] ticker unavailable for ${bot.id} (${bot.exchange} ${bot.pair})`);
              continue;
            }
            latestTickers.push({ pair: bot.pair, venue: ticker.venue, last: Number(ticker.last.toFixed(2)), carryBps: Math.round(ticker.annualCarryBps) });
            const hist = priceHistory.get(bot.id) || [];
            hist.push(ticker.last);
            if (hist.length > 60) hist.shift();
            priceHistory.set(bot.id, hist);

            let cfg = {};
            try { cfg = JSON.parse(bot.config_json || '{}'); } catch { cfg = {}; }
            const pos = positionMap.get(bot.id) || null;
            const sig = evaluateBotSignal({ bot, cfg, ticker, history: hist, position: pos, regime: currentRegime });
            if (sig) {
              recordPaperExecution(db, { bot, signal: sig, price: ticker.last, positionMap });
            } else {
              db.prepare('UPDATE bots SET last_tick_at = ?, updated_at = ? WHERE id = ?').run(Date.now(), Date.now(), bot.id);
            }
          }

          if (latestTickers.length > 0) {
            latestTickersForAdvisor = latestTickers;
          }

          const elapsedMs = Date.now() - t0;
          hb.ticks += 1;
          hb.lastTickMs = Date.now();
          hb.lastStatus = 'ok';
          hb.consecutiveFailures = 0;
          hb.regime = currentRegime;
          hb.elapsedMs = elapsedMs;
          writeJsonAtomic(hbFile, hb);
          console.log(`[ticker] tick #${hb.ticks} ok — bots=${bots.length} regime=${currentRegime} ${latestTickers.map((t) => `${t.pair}=${t.last}`).join(' ')} elapsedMs=${elapsedMs}`);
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
      latestTickersForAdvisor &&
      (lastAdvisorMs === 0 || Date.now() - lastAdvisorMs >= advisorIntervalMs)
    ) {
      lastAdvisorMs = Date.now();
      advisorInFlight = true;
      runSlowLoopRegimeAdvisor({ gatewayPort, apiKeyFile, stateDir, marketSnapshot: latestTickersForAdvisor })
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
