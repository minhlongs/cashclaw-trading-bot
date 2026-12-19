/**
 * cc-top-hud.mjs — Bloomberg-style Terminal Cockpit for CashClaw Metal (Terminal-Only).
 *
 * Visual parity with PolyKit's `poly-top-hud.mjs`:
 *   - Read-only SQLite snapshot against local Miniflare D1 (`DatabaseSync({ open: true, readOnly: true })`)
 *   - Trailing 8 KB read of `ticker.log` (never loads full log into memory)
 *   - Framed ANSI layout scaled to terminal width, hidden cursor during watch, full TTY restore in finally
 */

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';
const TAIL_BYTES = 8192;

const cleanText = (v, fb = '') => String(v ?? fb).replace(/[\x00-\x1f\x7f]/g, '').trim() || fb;
const visLen = (s) => String(s).replace(ANSI_RE, '').length;

function padRight(s, width) {
  const len = visLen(s);
  if (len >= width) return truncateVis(s, width);
  return s + ' '.repeat(width - len);
}

function truncateVis(s, max) {
  if (max <= 0) return '';
  let out = '';
  let vis = 0;
  let i = 0;
  while (i < s.length && vis < max) {
    if (s[i] === '\x1b') {
      const m = s.slice(i).match(/^\x1b\[[0-9;]*m/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += s[i];
    vis += 1;
    i += 1;
  }
  return out + (out.includes('\x1b[') && !out.endsWith(RESET) ? RESET : '');
}

const fmtUsd = (n) => {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '$0.00';
  const sign = v < 0 ? '-' : v > 0 ? '+' : '';
  return `${sign}$${Math.abs(v).toFixed(2)}`;
};

const colorPnl = (n) => {
  const v = Number(n ?? 0);
  if (v > 0.005) return `${GREEN}${fmtUsd(v)}${RESET}`;
  if (v < -0.005) return `${RED}${fmtUsd(v)}${RESET}`;
  return `${DIM}$0.00${RESET}`;
};

export function readD1CockpitSnapshot(sqlitePath, { botLimit = 8, posLimit = 8 } = {}) {
  const empty = {
    ok: false,
    bots: [],
    positions: [],
    activeBots: 0,
    totalBots: 0,
    openPositions: 0,
    totalTrades: 0,
    realizedPnl: 0,
    openCircuitBreakers: 0,
    leases: 0,
  };
  if (!sqlitePath || !fs.existsSync(sqlitePath)) return empty;
  let db;
  try {
    db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
    db.exec('PRAGMA busy_timeout = 1200;');
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    );
    let bots = [];
    let totalBots = 0;
    let activeBots = 0;
    if (tables.has('bots')) {
      const c = db.prepare("SELECT COUNT(*) AS tot, SUM(CASE WHEN LOWER(status) IN ('paper_test','running','active') THEN 1 ELSE 0 END) AS act FROM bots").get();
      totalBots = Number(c?.tot ?? 0);
      activeBots = Number(c?.act ?? 0);
      bots = db
        .prepare("SELECT id, name, strategy, pair, status, capital_allocated, total_pnl, max_drawdown, total_trades FROM bots WHERE LOWER(status) IN ('paper_test','running','active') ORDER BY updated_at DESC LIMIT ?")
        .all(botLimit);
    }
    let positions = [];
    let openPositions = 0;
    if (tables.has('paper_ledger_positions')) {
      const pCnt = db.prepare('SELECT COUNT(*) AS c FROM paper_ledger_positions WHERE ABS(signed_qty_base) > 0').get();
      openPositions = Number(pCnt?.c ?? 0);
      positions = db
        .prepare('SELECT bot_id, symbol, signed_qty_base, open_notional_micro_usd, open_margin_micro_usd FROM paper_ledger_positions WHERE ABS(signed_qty_base) > 0 ORDER BY updated_at_ms DESC LIMIT ?')
        .all(posLimit);
    }
    let totalTrades = 0;
    let realizedPnl = 0;
    if (tables.has('trades')) {
      const tRow = db.prepare('SELECT COUNT(*) AS c FROM trades').get();
      totalTrades = Number(tRow?.c ?? 0);
    }
    if (tables.has('bots')) {
      const pRow = db.prepare("SELECT COALESCE(SUM(total_pnl), 0) AS pnl FROM bots WHERE LOWER(status) IN ('paper_test','running','active')").get();
      realizedPnl = Number(pRow?.pnl ?? 0);
    }
    let openCircuitBreakers = 0;
    if (tables.has('circuit_breaker_state')) {
      const cb = db.prepare("SELECT COUNT(*) AS c FROM circuit_breaker_state WHERE LOWER(state) != 'closed'").get();
      openCircuitBreakers = Number(cb?.c ?? 0);
    }
    let leases = 0;
    if (tables.has('scheduler_bot_leases')) {
      const l = db.prepare('SELECT COUNT(*) AS c FROM scheduler_bot_leases').get();
      leases = Number(l?.c ?? 0);
    }
    return { ok: true, bots, positions, activeBots, totalBots, openPositions, totalTrades, realizedPnl, openCircuitBreakers, leases };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readTickerLogTail(logPath, filter = 'ALL', maxLines = 5) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  let fd;
  try {
    const stat = fs.statSync(logPath);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const len = stat.size - start;
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    fd = fs.openSync(logPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const lines = text.split('\n').map((l) => cleanText(l)).filter(Boolean);
    const filtered = lines.filter((l) => {
      if (filter === 'ERR') return /fail|err|warn/i.test(l);
      if (filter === 'TICKS') return /\[ticker\] tick #/i.test(l);
      return true;
    });
    return filtered.slice(-maxLines).reverse();
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function renderCashClawTopHud({
  status,
  d1Snap,
  logLines = [],
  filter = 'ALL',
  columns = process.stdout.columns || 108,
  rows = process.stdout.rows || 30,
  appEnabled = false,
  regimeInfo = null,
  binhPhap = null,
} = {}) {
  const width = Math.max(84, Math.min(128, Number(columns) || 108));
  const inner = width - 4;
  const hline = (ch = '-') => `+${ch.repeat(width - 2)}+`;
  const row = (txt) => `| ${padRight(txt, inner)} |`;

  const b = status?.backend || {};
  const g = status?.gateway || {};
  const t = status?.ticker || {};
  const d1 = status?.d1 || {};
  const hb = t.heartbeat || {};
  const ageSec = hb.lastTickMs ? Math.max(0, Math.round((Date.now() - hb.lastTickMs) / 1000)) : null;

  const tickerBadge = t.alive
    ? `${GREEN}ALIVE${RESET} (PID ${t.pid ?? '-'} ${ageSec !== null ? `hb ${ageSec}s` : 'idle'})`
    : `${RED}STOPPED${RESET}`;
  const modeBadge = appEnabled ? `${YELLOW}WEB+TERM${RESET}` : `${CYAN}TERMINAL-ONLY${RESET}`;
  const gwBadge = g.up ? `${GREEN}GW:${g.port ?? 8093}${RESET}` : `${RED}GW:DOWN${RESET}`;
  const posture = cleanText(binhPhap?.posture || hb.posture || 'CHINH_CHIEN', 'CHINH_CHIEN').toUpperCase();
  const postureBadge = posture === 'AN_BINH'
    ? `${RED}${posture}${RESET}`
    : posture === 'PHONG_NGU'
      ? `${YELLOW}${posture}${RESET}`
      : posture === 'TONG_CONG'
        ? `${GREEN}${posture}${RESET}`
        : `${CYAN}${posture}${RESET}`;
  const regName = cleanText(regimeInfo?.regime || hb.regime || 'ranging', 'ranging').toUpperCase();
  const regConfNum = Number(regimeInfo?.confidence);
  const regConf = regimeInfo?.confidence != null && Number.isFinite(regConfNum) ? `(${regConfNum.toFixed(2)})` : '';
  const regBadge = regName === 'HIGH_VOL_HALT'
    ? `${RED}REG:${regName}${regConf}${RESET}`
    : regName === 'TRENDING'
      ? `${YELLOW}REG:${regName}${regConf}${RESET}`
      : `${CYAN}REG:${regName}${regConf}${RESET}`;

  const snap = d1Snap || { ok: false, bots: [], positions: [], activeBots: 0, totalBots: 0, openPositions: 0, totalTrades: 0, realizedPnl: 0, openCircuitBreakers: 0, leases: 0 };
  const cbBadge = snap.openCircuitBreakers > 0 || binhPhap?.killSwitchTriggered ? `${RED}CB:TRIP${RESET}` : `${GREEN}CB:OK${RESET}`;
  const mtmUsd = Number(binhPhap?.openMtmUsd ?? 0);
  const mtmDdPct = Number(binhPhap?.mtmDdPct ?? 0);
  const llmTag = b.mode === 'attached'
    ? `${GREEN}ATTACHED${RESET} :${b.port ?? 8090} (PID ${b.pid ?? '-'}, RSS ${Number(b.rssGb ?? 0).toFixed(1)}G)`
    : b.mode === 'booted'
      ? `${CYAN}OWN${RESET} :${b.port ?? 8090} (PID ${b.pid ?? '-'})`
      : `${RED}DOWN${RESET}`;
  const launchdTag = status?.launchd?.loaded ? `${GREEN}loaded${RESET}` : `${DIM}manual${RESET}`;
  const bpMap = new Map((binhPhap?.bots || []).map((x) => [x.id, x]));

  const out = [];
  out.push(hline('='));
  out.push(row(` ${BOLD}CASHCLAW DESK${RESET} | ${postureBadge} | DAEMON: ${tickerBadge} | ${modeBadge} | ${gwBadge} | ${regBadge}`));
  out.push(hline('-'));
  out.push(
    row(
      `Bots ${BOLD}${snap.activeBots}/${snap.totalBots}${RESET} | OpenPos ${CYAN}${snap.openPositions}${RESET} | MTM ${colorPnl(mtmUsd)} | MaxDD ${mtmDdPct >= 5 ? RED : CYAN}${mtmDdPct.toFixed(2)}%${RESET} | Realized ${colorPnl(snap.realizedPnl)} | ${cbBadge}`,
    ),
  );
  out.push(
    row(
      `Metal: ${llmTag} | GW reqs ${g.metrics?.requestsTotal ?? 0} | 429/503/504 ${g.metrics?.status429 ?? 0}/${g.metrics?.status503 ?? 0}/${g.metrics?.status504 ?? 0} | Ticks ${hb.ticks ?? 0} (fail ${hb.consecutiveFailures ?? hb.failures ?? 0}) | Svc ${launchdTag}`,
    ),
  );
  out.push(hline('-'));

  // Active Bots table (with Binh Phap Terrain + 5-Spy)
  out.push(row(`${DIM}${'ACTIVE BOTS'.padEnd(20)} ${'PAIR'.padEnd(10)} ${'TERRAIN'.padEnd(10)} ${'SPY'.padEnd(5)} ${'STATUS'.padEnd(7)} ${'ALLOC'.padStart(7)} ${'PNL'.padStart(9)} ${'DD%'.padStart(6)} ${'TRD'.padStart(4)}${RESET}`));
  if (snap.bots.length === 0) {
    out.push(row(`${DIM}(no active bots registered in local D1 yet)${RESET}`));
  } else {
    for (const bot of snap.bots) {
      const st = String(bot.status || 'idle').toUpperCase();
      const dispSt = st === 'PAPER_TEST' ? 'PAPER' : st;
      const stCol = st === 'PAPER_TEST' || st === 'RUNNING' || st === 'ACTIVE' ? `${GREEN}${dispSt.padEnd(7)}${RESET}` : `${DIM}${dispSt.padEnd(7)}${RESET}`;
      const bp = bpMap.get(bot.id);
      const ter = cleanText(bp?.terrain, 'WAIT').slice(0, 10);
      const terCol = ter === 'TUYET_DIA' ? `${RED}${ter.padEnd(10)}${RESET}` : ter === 'TRANH_DIA' || ter === 'THONG_DIA' ? `${GREEN}${ter.padEnd(10)}${RESET}` : `${DIM}${ter.padEnd(10)}${RESET}`;
      const spy = cleanText(bp?.spies, '-').padEnd(5);
      const ddStr = `${Number(bot.max_drawdown ?? 0).toFixed(1)}%`.padStart(6);
      out.push(
        row(
          `${cleanText(bot.name, bot.id).slice(0, 20).padEnd(20)} ${cleanText(bot.pair, '-').slice(0, 10).padEnd(10)} ${terCol} ${spy} ${stCol} ${`$${Number(bot.capital_allocated ?? 0).toFixed(0)}`.padStart(7)} ${padRight(colorPnl(bot.total_pnl), 9)} ${ddStr} ${String(bot.total_trades ?? 0).padStart(4)}`,
        ),
      );
    }
  }

  out.push(hline('-'));
  // Paper Ledger Positions table
  out.push(row(`${DIM}${'PAPER LEDGER POSITIONS'.padEnd(28)} ${'SYMBOL'.padEnd(14)} ${'QTY'.padStart(12)} ${'NOTIONAL'.padStart(12)} ${'MARGIN'.padStart(12)}${RESET}`));
  if (snap.positions.length === 0) {
    out.push(row(`${DIM}(no open paper ledger positions in local D1)${RESET}`));
  } else {
    for (const pos of snap.positions) {
      const qtyBase = Number(pos.signed_qty_base ?? 0) / 1e6;
      const notional = Number(pos.open_notional_micro_usd ?? 0) / 1e6;
      const margin = Number(pos.open_margin_micro_usd ?? 0) / 1e6;
      out.push(
        row(
          `${cleanText(pos.bot_id, '-').slice(0, 28).padEnd(28)} ${cleanText(pos.symbol, '-').slice(0, 14).padEnd(14)} ${qtyBase.toFixed(4).padStart(12)} ${`$${notional.toFixed(2)}`.padStart(12)} ${`$${margin.toFixed(2)}`.padStart(12)}`,
        ),
      );
    }
  }

  out.push(hline('-'));
  out.push(row(`${DIM}LIVE CRON / EVENT TAPE [filter: ${filter}]${RESET}`));
  const maxTape = Math.max(3, Math.min(6, (Number(rows) || 30) - out.length - 3));
  const tape = logLines.slice(0, maxTape);
  if (tape.length === 0) {
    out.push(row(`${DIM}(no ticker events yet)${RESET}`));
  } else {
    for (const l of tape) {
      const colored = /fail|err/i.test(l) ? `${RED}${l}${RESET}` : l;
      out.push(row(colored));
    }
  }

  out.push(hline('-'));
  const kv = g.metrics?.kvCacheHitPct != null ? `KV ${Number(g.metrics.kvCacheHitPct).toFixed(1)}% | ` : '';
  out.push(
    row(
      `${CYAN}METAL:${RESET} ${kv}req ${g.metrics?.requestsTotal ?? 0} | ${DIM}[q]uit [space]ref [f]ilter (ALL/TICKS/ERR)${RESET}`,
    ),
  );
  out.push(hline('='));
  return out.join('\n');
}
