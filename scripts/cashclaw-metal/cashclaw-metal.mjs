#!/usr/bin/env node
/**
 * cashclaw-metal.mjs — CashClaw Metal Kit CLI (issue #88).
 *
 * Local-first runtime for the CashClaw trading bot on Apple Silicon (M1 Max target),
 * ported from PolyKit runtime DNA (`~/algo-trader/scripts/polykit-metal/`).
 * Zero npm runtime dependencies. Zero hardcoded machine paths (env-overridable).
 *
 * Two-layer posture:
 *   - LLM plane: ATTACH to a running QuantKit `llama serve :8090` when present (never spawn a
 *     second ~23 GB resident model on a 64 GB Mac). Attach-only: CashClaw does NOT spawn its own
 *     llama on :8090 and does NOT spawn its own gateway on :8093. It attaches to the shared
 *     QuantKit llama on :8090 and the shared gateway on :8091 using the shared canonical api-key.
 *   - App plane: `opennextjs-cloudflare preview` on :8787 with local Miniflare D1
 *     (`.wrangler/state/v3/d1/`), plus a 24/7 local cron ticker driving `scheduled()`
 *     in-process (the built opennext worker exports fetch only — no `scheduled` handler).
 *
 * Commands:
 *   cashclaw-metal doctor [--json]        Hardware, binaries, model, D1 state, ports, attach detection
 *   cashclaw-metal setup                  Provision state dirs, Spotlight guards, API key, kit, launchd agent
 *   cashclaw-metal start [--backend-only] Attach to QuantKit llama :8090 + gateway :8091; boot app (:8787) + ticker
 *                                         --backend-only: ensure :8090 backend is attached (skip the rest)
 *                                         (this is the gateway's automatic wake path)
 *   cashclaw-metal stop                   Bootout launchd agent; stop ticker/app/gateway; :8090 only if booted
 *   cashclaw-metal restart                stop + start
 *   cashclaw-metal status [--json]        Live gateway/backend/app/ticker/D1/launchd health
 *   cashclaw-metal hud                    Write state/hud-status.txt for the statusline
 *   cashclaw-metal d1 migrate|preflight|status
 *   cashclaw-metal gate                   npm run quality:gate
 *   cashclaw-metal bench [--runs=N] [--max-tokens=N]
 *                                         TTFT + decode tok/s benchmark through gateway :8091
 *   cashclaw-metal supervise              (launchd-only) keep the stack alive; never run by hand
 *   cashclaw-metal solana <subcommand>    Standalone Python Solana DevWatch desk (non-custodial, paper-only)
 *   cashclaw-metal ui                     Open the local app on :8787
 *
 * Env overrides: CASHCLAW_DATA_HOME, CASHCLAW_STATE_DIR, CASHCLAW_REPO_ROOT, CASHCLAW_BIN_DIR,
 *   CASHCLAW_PORT (llama/backend, default 8090), CASHCLAW_GATEWAY_PORT (default 8091),
 *   CASHCLAW_APP_PORT (default 8787), CASHCLAW_MODEL_PATH, CASHCLAW_MODEL_DIR,
 *   CASHCLAW_JINJA_PATH, CASHCLAW_LLAMA_BIN, CASHCLAW_THERMAL_PROFILE, CASHCLAW_MODEL_QUANT,
 *   CASHCLAW_REMOTE_URL, CASHCLAW_D1_SQLITE.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { detectAppleHardware, computeMetalServerPlan } from './hardware-profile.mjs';
import { readD1CockpitSnapshot, readTickerLogTail, renderCashClawTopHud } from './hud/cc-top-hud.mjs';
import { seedPaperBots } from './seed-paper-bots.mjs';
import { resolveBinhPhapDbPath } from './binh-phap-db.mjs';
import { emitFleetTelemetry } from './paper-bot-daemon.mjs';

// ---------------------------------------------------------------------------
// Loopback proxy hygiene — set BEFORE any fetch/spawn (PolyKit pattern).
// ---------------------------------------------------------------------------
const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1,192.168.0.0/16,10.0.0.0/8,*.local';
function buildNoProxyValue(existing) {
  const parts = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of LOOPBACK_NO_PROXY.split(',')) {
    if (!parts.includes(p)) parts.push(p);
  }
  return parts.join(',');
}
process.env.NO_PROXY = buildNoProxyValue(process.env.NO_PROXY);
process.env.no_proxy = process.env.NO_PROXY;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
function gitRoot(startDir) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: startDir,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function resolveConfig(env = process.env) {
  const repoRoot =
    env.CASHCLAW_REPO_ROOT ||
    gitRoot(SCRIPT_DIR) ||
    path.resolve(SCRIPT_DIR, '..', '..');
  const dataHome = env.CASHCLAW_DATA_HOME || path.join(HOME, '.local', 'share', 'cashclaw-metal');
  const stateDir = env.CASHCLAW_STATE_DIR || path.join(dataHome, 'state');
  const binDir = env.CASHCLAW_BIN_DIR || path.join(HOME, '.local', 'bin');
  const polykitDataHome = path.join(HOME, '.local', 'share', 'polykit-metal');
  const binhPhapDb = resolveBinhPhapDbPath({ stateDir, dataHome });
  const currentEntry = path.join(dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
  return {
    repoRoot,
    dataHome,
    stateDir,
    binDir,
    currentEntry,
    binhPhapDb,
    backendPort: Number(env.CASHCLAW_PORT) || 8090,
    gatewayPort: Number(env.CASHCLAW_GATEWAY_PORT) || 8091,
    appPort: Number(env.CASHCLAW_APP_PORT) || 8787,
    cloudflaredPort: Number(env.CASHCLAW_CLOUDFLARED_PORT) || 1080,
    apiKeyFile: path.join(dataHome, 'api-key.secret'),
    // PolyKit runs llama with --api-key-file pointing at its own secret; when attached we
    // must forward THAT token upstream while still verifying clients against our own.
    polykitApiKeyFile: path.join(polykitDataHome, 'api-key.secret'),
    polykitTemplate: path.join(HOME, 'algo-trader', 'scripts', 'polykit-metal', 'templates', 'qwen4_claude_code.jinja'),
    modelDir: env.CASHCLAW_MODEL_DIR || path.join(polykitDataHome, 'models'),
    legacyModelDir: path.join(HOME, '.local', 'share', 'qwen4', 'models'),
    jinjaCandidates: [
      env.CASHCLAW_JINJA_PATH || '',
      path.join(SCRIPT_DIR, 'templates', 'qwen4_claude_code.jinja'),
      path.join(HOME, 'algo-trader', 'scripts', 'polykit-metal', 'templates', 'qwen4_claude_code.jinja'),
    ].filter(Boolean),
    d1StateDir: env.CASHCLAW_D1_SQLITE
      ? path.dirname(env.CASHCLAW_D1_SQLITE)
      : path.join(repoRoot, '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject'),
    paths: {
      gatewayPid: path.join(stateDir, 'gateway.pid'),
      appPid: path.join(stateDir, 'app.pid'),
      appPgid: path.join(stateDir, 'app-pgid.pid'),
      tickerPid: path.join(stateDir, 'ticker.pid'),
      llamaPid: path.join(stateDir, 'llama.pid'),
      supervisePid: path.join(stateDir, 'supervise.pid'),
      ownership: path.join(stateDir, 'llama-ownership.json'),
      startLock: path.join(stateDir, 'start-lock.json'),
      bootLock: path.join(stateDir, 'boot.lock'),
      pauseFile: path.join(stateDir, 'pause.flag'),
      gatewayLog: path.join(stateDir, 'gateway.log'),
      backendLog: path.join(stateDir, 'backend.log'),
      appLog: path.join(stateDir, 'app.log'),
      tickerLog: path.join(stateDir, 'ticker.log'),
      hud: path.join(stateDir, 'hud-status.txt'),
      gatewayScript: path.join(SCRIPT_DIR, 'metal-gateway.mjs'),
      appRunner: path.join(SCRIPT_DIR, 'local-app-runner.mjs'),
      tickerScript: path.join(SCRIPT_DIR, 'paper-bot-daemon.mjs'),
      statuslineScript: path.join(SCRIPT_DIR, 'hud', 'cc-statusline.sh'),
    },
  };
}

// ---------------------------------------------------------------------------
// Secure fs helpers (PolyKit DNA)
// ---------------------------------------------------------------------------
function assertNotSymlink(target, label) {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing ${label} "${target}": path is a symlink.`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.message?.startsWith('Refusing')) throw err;
  }
}

function ensureSecureDir(dir) {
  assertNotSymlink(dir, 'directory');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on exotic filesystems.
  }
}

function writeSecureFile(file, content, { mode = 0o600 } = {}) {
  assertNotSymlink(file, 'file');
  ensureSecureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function touchNeverIndex(dir, create = true) {
  try {
    if (create && !fs.existsSync(dir)) return;
    const marker = path.join(dir, '.metadata_never_index');
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', { mode: 0o644 });
  } catch {
    // Non-fatal.
  }
}

export function ensureGitExcludeNeverIndex(repoRoot) {
  try {
    const gitPath = repoRoot ? path.join(repoRoot, '.git') : '';
    if (!gitPath || !fs.existsSync(gitPath) || !fs.statSync(gitPath).isDirectory()) return false;
    const excludeDir = path.join(gitPath, 'info');
    const excludeFile = path.join(excludeDir, 'exclude');
    fs.mkdirSync(excludeDir, { recursive: true });
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!existing.split('\n').includes('.metadata_never_index')) {
      fs.appendFileSync(excludeFile, `${existing && !existing.endsWith('\n') ? '\n' : ''}.metadata_never_index\n`);
    }
    return true;
  } catch {
    // Non-fatal.
    return false;
  }
}

function ensureApiKey(cfg) {
  if (fs.existsSync(cfg.apiKeyFile)) {
    const existing = fs.readFileSync(cfg.apiKeyFile, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  const token = `cc-metal-${crypto.randomBytes(24).toString('hex')}`;
  writeSecureFile(cfg.apiKeyFile, `${token}\n`);
  return token;
}

function readExpectedToken(file, fallback = '') {
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return token.length >= 24 ? token : fallback;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Binary / model resolution (PolyKit DNA)
// ---------------------------------------------------------------------------
function whichSync(binName, extraDirs = []) {
  const candidates = [];
  for (const dir of extraDirs) candidates.push(path.join(dir, binName));
  try {
    const out = execFileSync('/usr/bin/which', [binName], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) candidates.push(out);
  } catch {
    // fall through to manual PATH scan
    for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(dir, binName));
    }
  }
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // keep scanning
    }
  }
  return null;
}

function resolveLlamaBin(cfg) {
  const fromEnv = process.env.CASHCLAW_LLAMA_BIN || '';
  if (fromEnv) {
    const st = fs.existsSync(fromEnv) ? fs.statSync(fromEnv) : null;
    if (st?.isFile()) return fromEnv;
  }
  return whichSync('llama-server', [cfg.binDir, path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'])
    || whichSync('llama', [cfg.binDir, '/opt/homebrew/bin', '/usr/local/bin']);
}

function findGgufPart1(dir, preferredQuant = '') {
  if (!dir || !fs.existsSync(dir)) return null;
  const visited = new Set();
  const quant = String(preferredQuant || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const preferredRe = quant ? new RegExp(`${quant}.*00001-of-\\d+\\.gguf$|${quant}\\.gguf$`, 'i') : null;
  let fallback = null;
  const walk = (current, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        let real;
        try {
          real = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (visited.has(real)) continue;
        visited.add(real);
        const st = fs.statSync(real);
        if (st.isDirectory()) walk(real, depth + 1);
        else if (/\.gguf$/i.test(real)) {
          if (preferredRe && preferredRe.test(entry.name)) return real;
          if (!fallback) fallback = real;
        }
      } else if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (/\.gguf$/i.test(entry.name)) {
        if (preferredRe && preferredRe.test(entry.name)) return full;
        if (!fallback) fallback = full;
      }
      if (fallback && preferredRe && preferredRe.test(fallback)) return fallback;
    }
    return null;
  };
  return walk(dir, 0) || fallback;
}

function resolveModelPath(cfg) {
  const explicit = process.env.CASHCLAW_MODEL_PATH || '';
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`CASHCLAW_MODEL_PATH does not exist: ${explicit}`);
    return explicit;
  }
  const quant = process.env.CASHCLAW_MODEL_QUANT || 'UD-IQ4_XS';
  return (
    findGgufPart1(cfg.modelDir, quant) ||
    findGgufPart1(cfg.legacyModelDir, quant) ||
    findGgufPart1(cfg.modelDir, '') ||
    findGgufPart1(cfg.legacyModelDir, '') ||
    null
  );
}

function resolveJinjaPath(cfg) {
  for (const candidate of cfg.jinjaCandidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP helpers (PolyKit DNA)
// ---------------------------------------------------------------------------
async function httpRequestJson(url, { token = '', timeoutMs = 5000, method = 'GET' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json' };
    if (token) {
      headers.authorization = `Bearer ${token}`;
      headers['x-api-key'] = token;
    }
    const res = await fetch(url, { method, headers, signal: controller.signal });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function isBackendHealthy(cfg, token) {
  try {
    const res = await httpRequestJson(`http://127.0.0.1:${cfg.backendPort}/health`, {
      token,
      timeoutMs: 3000,
    });
    return res.ok && res.status === 200 && (res.body?.status === 'ok' || res.body === null);
  } catch {
    return false;
  }
}

async function probeGatewayInfo(cfg) {
  try {
    const res = await httpRequestJson(`http://127.0.0.1:${cfg.gatewayPort}/gateway/health`, { timeoutMs: 3000 });
    return {
      ok: Boolean(res.ok && res.body?.gateway === 'up'),
      gatewayVersion: res.body?.gatewayVersion ?? null,
      upstreamKeyMode: res.body?.upstreamKeyMode ?? null,
      maxConcurrentMessages:
        typeof res.body?.maxConcurrentMessages === 'number' ? res.body.maxConcurrentMessages : null,
    };
  } catch {
    return { ok: false, gatewayVersion: null, upstreamKeyMode: null, maxConcurrentMessages: null };
  }
}

async function probeGatewayHealth(cfg) {
  const info = await probeGatewayInfo(cfg);
  return info.ok;
}

async function probeAppHealth(cfg) {
  try {
    const res = await httpRequestJson(`http://127.0.0.1:${cfg.appPort}/api/health`, { timeoutMs: 3000 });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Process helpers (PolyKit DNA)
// ---------------------------------------------------------------------------
function listProcsByRegex(re) {
  // Retry: under heavy load (load1 > 30 is common on this box during desk runs) a
  // single 3s ps timeout would silently report "no processes" and flip status to DOWN.
  // Returns null ONLY when all 3 attempts failed — callers MUST treat null as
  // "unknown" (fail closed: refuse to boot), never as "no processes".
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = execFileSync('ps', ['-axo', 'pid=,rss=,pcpu=,command='], {
        encoding: 'utf8',
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const procs = [];
      for (const line of out.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
        if (!m) continue;
        if (re.test(m[4])) {
          procs.push({ pid: Number(m[1]), rssKb: Number(m[2]), cpu: Number(m[3]), command: m[4] });
        }
      }
      return procs;
    } catch {
      if (attempt < 2) {
        try {
          execFileSync('sleep', ['0.5'], { timeout: 2000 });
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function findRunningLlamaPids(port) {
  const re = new RegExp(String.raw`llama(\s|-)serve\b.*--port\s+${port}\b`);
  return listProcsByRegex(re);
}

function findRunningGatewayPids(port) {
  const re = new RegExp(`metal-gateway\\.mjs\\b.*--port\\s+${port}\\b`);
  return listProcsByRegex(re);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readPidFile(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readOwnership(cfg) {
  try {
    const data = JSON.parse(fs.readFileSync(cfg.paths.ownership, 'utf8'));
    if (data && typeof data.pid === 'number') return data;
  } catch {
    // ignore
  }
  return null;
}

function writeOwnership(cfg, ownership) {
  writeSecureFile(cfg.paths.ownership, `${JSON.stringify({ ...ownership, startedAtMs: Date.now() }, null, 2)}\n`);
}

function clearOwnership(cfg) {
  try {
    fs.unlinkSync(cfg.paths.ownership);
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Cross-process boot lock (finding 8): serializes the check-and-spawn window
// in bootBackend so two concurrent starters (manual `start` + supervise loop +
// gateway wake) can never both see "down" and both spawn a llama.
// O_EXCL create is atomic; a lock whose holder is dead or older than 180s is
// treated as stale and reclaimed.
// ---------------------------------------------------------------------------
function acquireBootLock(cfg) {
  const lockFile = cfg.paths.bootLock;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, ts: Date.now() })}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = true;
      try {
        const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const pid = Number(data?.pid);
        const ts = Number(data?.ts);
        stale = !(
          Number.isInteger(pid) && pid > 0 && isPidAlive(pid) &&
          Number.isFinite(ts) && Date.now() - ts < 180_000
        );
      } catch {
        stale = true;
      }
      if (!stale) return false; // another boot genuinely in flight
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // lost the reclaim race — retry the atomic create once
      }
    }
  }
  return false;
}

function releaseBootLock(cfg) {
  try {
    fs.unlinkSync(cfg.paths.bootLock);
  } catch {
    // ignore
  }
}

function tailFile(file, lines = 30) {
  try {
    const content = fs.readFileSync(file, 'utf8');
    const all = content.split('\n');
    return all.slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnDetached(bin, args, { logFile, env = {}, cwd } = {}) {
  ensureSecureDir(path.dirname(logFile));
  // Append mode: truncating on every spawn destroys the previous run's failure evidence.
  const fd = fs.openSync(logFile, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } catch {
    // best effort
  }
  const child = spawn(bin, args, {
    detached: true,
    stdio: ['ignore', fd, fd],
    cwd: cwd || process.cwd(),
    env: { ...process.env, ...env, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy },
  });
  fs.closeSync(fd);
  child.unref();
  return child;
}

// ---------------------------------------------------------------------------
// launchd (reboot-proof 24/7 desk — Founder decision #3, same posture as PolyKit)
// ---------------------------------------------------------------------------
const LAUNCHD_LABEL = 'com.cashclaw.metal';

function launchAgentPlistPath() {
  return path.join(HOME, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

function launchdJobLoaded() {
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}/${LAUNCHD_LABEL}`], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function launchdBootout() {
  try {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${LAUNCHD_LABEL}`], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export function renderLaunchAgentPlist(cfg) {
  const tmplPath = path.join(SCRIPT_DIR, 'templates', `${LAUNCHD_LABEL}.plist.tmpl`);
  if (!fs.existsSync(tmplPath)) return null;
  const currentEntry =
    cfg.currentEntry ||
    path.join(cfg.dataHome, 'current', 'scripts', 'cashclaw-metal', 'cashclaw-metal.mjs');
  return fs
    .readFileSync(tmplPath, 'utf8')
    .replaceAll('{{NODE_BIN}}', process.execPath)
    .replaceAll('{{CURRENT_ENTRY}}', currentEntry)
    .replaceAll('{{REPO_ROOT}}', cfg.repoRoot)
    .replaceAll('{{USER_HOME}}', HOME)
    .replaceAll('{{DATA_HOME}}', cfg.dataHome)
    .replaceAll('{{STATE_DIR}}', cfg.stateDir);
}

// launchd teardown after bootout is async; an immediate bootstrap can hit a
// transient "Bootstrap failed: 5: Input/output error". Retry briefly and treat
// "job already loaded" as success (idempotent re-install).
function launchdBootstrapWithRetry(dest, attempts = 4) {
  let lastErr = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (launchdJobLoaded()) return { ok: true };
    const res = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, dest], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (res.status === 0 || launchdJobLoaded()) return { ok: true };
    lastErr = (res.stderr || res.stdout || '').trim().slice(-200);
    if (attempt < attempts) spawnSync('sleep', ['2'], { timeout: 5_000 });
  }
  return { ok: false, error: lastErr };
}

function installLaunchAgent(cfg) {
  const xml = renderLaunchAgentPlist(cfg);
  if (!xml) {
    console.warn('[cashclaw-metal] plist template missing — skipping launchd install');
    return { ok: false, skipped: true };
  }
  const dest = launchAgentPlistPath();
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, xml, { mode: 0o644 });
  } catch (err) {
    console.warn(`[cashclaw-metal] could not write ${dest}: ${err.message}`);
    return { ok: false, skipped: false };
  }
  launchdBootout(); // best effort — makes re-install idempotent
  const res = launchdBootstrapWithRetry(dest);
  if (!res.ok) {
    console.warn(`[cashclaw-metal] launchctl bootstrap failed: ${res.error}`);
    return { ok: false, skipped: false };
  }
  console.log(`[cashclaw-metal] launchd agent ${LAUNCHD_LABEL} installed + loaded (${dest})`);
  return { ok: true, skipped: false };
}

function ensureLaunchAgentLoaded(cfg) {
  if (!fs.existsSync(launchAgentPlistPath())) return { ok: false, skipped: true };
  if (launchdJobLoaded()) return { ok: true, skipped: true, already: true };
  launchdBootout();
  const res = launchdBootstrapWithRetry(launchAgentPlistPath());
  if (!res.ok) {
    console.warn(`[cashclaw-metal] launchctl bootstrap failed: ${res.error}`);
    return { ok: false, skipped: false };
  }
  console.log(`[cashclaw-metal] launchd agent ${LAUNCHD_LABEL} loaded (reboot-proof)`);
  return { ok: true, skipped: false };
}

// ---------------------------------------------------------------------------
// Backend mode detection (attach PolyKit vs boot own vs down)
// ---------------------------------------------------------------------------
async function detectBackendMode(cfg) {
  const owner = readOwnership(cfg);
  const procs = findRunningLlamaPids(cfg.backendPort);
  // ps failed 3x — we cannot tell "down" from "running". Fail closed as unknown.
  if (procs === null) {
    return { mode: 'unknown', pid: null, healthy: false, rssGb: 0 };
  }
  const ownKey = readExpectedToken(cfg.apiKeyFile, '');
  const polykitKey = readExpectedToken(cfg.polykitApiKeyFile, '');
  const isBootedOwner = Boolean(owner?.mode === 'booted' && procs.some((p) => p.pid === owner.pid));
  // Select the matching token for the detected owner mode first (avoid 401 on booted failover when polykitKey exists)
  const primaryToken = isBootedOwner ? (ownKey || polykitKey) : (polykitKey || ownKey);
  const fallbackToken = isBootedOwner ? polykitKey : ownKey;
  let healthy = false;
  if (procs.length > 0) {
    healthy = await isBackendHealthy(cfg, primaryToken);
    if (!healthy && fallbackToken && fallbackToken !== primaryToken) {
      healthy = await isBackendHealthy(cfg, fallbackToken);
    }
  }

  if (isBootedOwner) {
    return { mode: 'booted', pid: owner.pid, healthy, rssGb: (procs.find((p) => p.pid === owner.pid)?.rssKb || 0) / 1048576 };
  }
  if (procs.length > 0) {
    return { mode: 'attached', pid: procs[0].pid, healthy, rssGb: procs[0].rssKb / 1048576 };
  }
  return { mode: 'down', pid: null, healthy: false, rssGb: 0 };
}

function upstreamTokenFileFor(cfg, mode) {
  // When attached to PolyKit, PolyKit's llama was booted with ITS OWN --api-key-file;
  // the gateway must forward that token upstream. When we booted :8090 ourselves,
  // our own key file is the upstream truth.
  if (mode === 'attached' && fs.existsSync(cfg.polykitApiKeyFile)) return cfg.polykitApiKeyFile;
  return cfg.apiKeyFile;
}

async function bootBackend(cfg) {
  const llamaBin = resolveLlamaBin(cfg);
  if (!llamaBin) {
    throw new Error('llama-server/llama binary not found. Install llama.cpp or set CASHCLAW_LLAMA_BIN.');
  }
  const modelPath = resolveModelPath(cfg);
  if (!modelPath) {
    throw new Error(
      `No Qwen4 GGUF found in ${cfg.modelDir} or ${cfg.legacyModelDir}. Set CASHCLAW_MODEL_PATH or run PolyKit setup.`,
    );
  }
  const jinjaPath = resolveJinjaPath(cfg);
  if (!jinjaPath) {
    throw new Error('qwen4_claude_code.jinja template not found (checked CASHCLAW_JINJA_PATH, scripts/cashclaw-metal/templates, PolyKit templates).');
  }
  const hw = detectAppleHardware(cfg.repoRoot);
  const plan = computeMetalServerPlan(hw, {
    host: '127.0.0.1',
    port: cfg.backendPort,
    modelPath,
    apiKeyFile: cfg.apiKeyFile,
    jinjaPath,
  });
  if (!plan.supportedLocal35B) {
    throw new Error(`Cannot boot local backend: ${plan.reason}`);
  }

  // Cross-process lock around the ENTIRE check-and-spawn window (finding 8):
  // a concurrent starter must never slip between "port is free" and "llama exists".
  if (!acquireBootLock(cfg)) {
    throw new Error(
      `Cannot boot backend :${cfg.backendPort}: another boot is in flight (lock ${cfg.paths.bootLock} held by a live process). Refusing to double-boot.`,
    );
  }
  try {
    const existing = findRunningLlamaPids(cfg.backendPort);
    if (existing === null) {
      throw new Error(
        `Cannot boot backend :${cfg.backendPort}: ps failed after 3 attempts — cannot verify the port is free. Refusing to boot (fail closed).`,
      );
    }
    if (existing.length > 0) {
      throw new Error(`Port ${cfg.backendPort} already serving llama (pid ${existing[0].pid}); refusing to double-boot.`);
    }

    console.log(`[cashclaw-metal] booting llama-server :${cfg.backendPort} (tier=${plan.tier}, model=${path.basename(modelPath)})`);
    const child = spawnDetached(llamaBin, plan.args, { logFile: cfg.paths.backendLog });
    writeSecureFile(cfg.paths.llamaPid, `${child.pid}\n`);
    writeOwnership(cfg, { mode: 'booted', pid: child.pid });

    const token = readExpectedToken(cfg.apiKeyFile, '');
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      if (!isPidAlive(child.pid)) {
        clearOwnership(cfg);
        throw new Error(`llama-server exited during boot.\n--- backend.log tail ---\n${tailFile(cfg.paths.backendLog, 30)}`);
      }
      if (await isBackendHealthy(cfg, token)) {
        console.log(`[cashclaw-metal] backend healthy on :${cfg.backendPort} (pid ${child.pid})`);
        return child.pid;
      }
    }
    clearOwnership(cfg);
    throw new Error(
      `llama-server did not become healthy within 90s.\n--- backend.log tail ---\n${tailFile(cfg.paths.backendLog, 30)}`,
    );
  } finally {
    releaseBootLock(cfg);
  }
}

/**
 * Determine whether CashClaw operates in attach-only gateway mode (default) or
 * explicit standalone gateway mode (`CASHCLAW_STANDALONE_GATEWAY=1`).
 * In attach-only mode, CashClaw MUST NEVER spawn or SIGTERM the shared QuantKit
 * gateway on :8091.
 */
export function resolveGatewayMode(cfg, env = process.env) {
  const standalone = env.CASHCLAW_STANDALONE_GATEWAY === '1';
  const attachOnly = !standalone;
  return {
    attachOnly,
    standalone,
    gatewayPort: cfg.gatewayPort,
  };
}

/**
 * Resolve the API key file passed to `paper-bot-daemon.mjs`.
 * When attaching to the shared QuantKit gateway on :8091, prefer PolyKit's
 * canonical secret if present so the daemon authenticates cleanly.
 */
export function resolveTickerApiKeyFile(cfg, env = process.env) {
  const { attachOnly } = resolveGatewayMode(cfg, env);
  if (attachOnly && cfg.gatewayPort === 8091 && fs.existsSync(cfg.polykitApiKeyFile)) {
    return cfg.polykitApiKeyFile;
  }
  return cfg.apiKeyFile;
}

async function startGateway(cfg, upstreamTokenFile, { quiet = false } = {}) {
  if (resolveGatewayMode(cfg).attachOnly) {
    throw new Error(
      `Refusing to start/restart gateway on :${cfg.gatewayPort} in attach-only mode (set CASHCLAW_STANDALONE_GATEWAY=1 to override).`,
    );
  }
  const running = findRunningGatewayPids(cfg.gatewayPort);
  if (running === null) {
    throw new Error(`ps failed after 3 attempts — cannot verify whether a gateway is already running on :${cfg.gatewayPort}; refusing to spawn (fail closed).`);
  }
  const expectedVersion = (() => {
    try { return String(Math.trunc(fs.statSync(cfg.paths.gatewayScript).mtimeMs)); } catch { return null; }
  })();
  const expectedKeyMode = upstreamTokenFile === cfg.polykitApiKeyFile ? 'polykit' : 'own';
  // Cap shared :8090 contention when attached to PolyKit (which owns Slot 0 of --parallel 2)
  const expectedConcurrency = expectedKeyMode === 'polykit' ? 1 : 3;

  if (running.length > 0) {
    const info = await probeGatewayInfo(cfg);
    const versionOk = !expectedVersion || info.gatewayVersion === expectedVersion;
    const keyModeOk = info.upstreamKeyMode === expectedKeyMode;
    const concOk = info.maxConcurrentMessages === expectedConcurrency;
    if (info.ok && versionOk && keyModeOk && concOk) {
      if (!quiet) console.log(`[cashclaw-metal] gateway already running on :${cfg.gatewayPort} (pid ${running[0].pid}, mode=${expectedKeyMode})`);
      return running[0].pid;
    }
    const reason = !info.ok
      ? 'unhealthy'
      : !keyModeOk
        ? `upstreamKeyMode drift (${info.upstreamKeyMode} -> ${expectedKeyMode})`
        : !versionOk
          ? `gatewayVersion drift (${info.gatewayVersion} -> ${expectedVersion})`
          : `concurrency drift (${info.maxConcurrentMessages} -> ${expectedConcurrency})`;
    console.log(`[cashclaw-metal] restarting gateway pid ${running[0].pid} on :${cfg.gatewayPort} (${reason})`);
    for (const p of running) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
    await sleep(600);
  }
  const args = [
    cfg.paths.gatewayScript,
    '--host', '127.0.0.1',
    '--port', String(cfg.gatewayPort),
    '--backend-port', String(cfg.backendPort),
    '--api-key-file', cfg.apiKeyFile,
    '--upstream-api-key-file', upstreamTokenFile,
    '--upstream-key-mode', expectedKeyMode,
    '--max-concurrent-messages', String(expectedConcurrency),
    '--pause-file', cfg.paths.pauseFile,
    '--start-lock-file', cfg.paths.startLock,
    '--state-dir', cfg.stateDir,
    '--cashclaw-script', fileURLToPath(import.meta.url),
  ];
  const child = spawnDetached(process.execPath, ['--no-warnings', ...args], { logFile: cfg.paths.gatewayLog });
  writeSecureFile(cfg.paths.gatewayPid, `${child.pid}\n`);
  for (let i = 0; i < 25; i++) {
    await sleep(120);
    if (await probeGatewayHealth(cfg)) {
      if (!quiet) console.log(`[cashclaw-metal] gateway healthy on :${cfg.gatewayPort} (pid ${child.pid})`);
      return child.pid;
    }
  }
  throw new Error(
    `gateway did not become healthy within 3s.\n--- gateway.log tail ---\n${tailFile(cfg.paths.gatewayLog, 20)}`,
  );
}

async function killAppProcessTree(cfg) {
  const appPgid = readPidFile(cfg.paths.appPgid);
  killPidFile(cfg, cfg.paths.appPid, 'app', /local-app-runner\.mjs\b/);
  const runners = listProcsByRegex(new RegExp(`local-app-runner\\.mjs\\b.*--port\\s+${cfg.appPort}\\b`)) || [];
  for (const r of runners) {
    try {
      process.kill(r.pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  let verifiedPgid = null;
  if (appPgid && appPgid > 1) {
    try {
      const pgidCmds = execFileSync('ps', ['-g', String(appPgid), '-o', 'command='], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (/opennextjs-cloudflare|wrangler|workerd|@esbuild/i.test(pgidCmds)) {
        verifiedPgid = appPgid;
      }
    } catch {
      // process group already gone
    }
  }
  if (verifiedPgid) {
    try {
      process.kill(-verifiedPgid, 'SIGTERM');
      console.log(`[cashclaw-metal] signaled app process group -${verifiedPgid}`);
    } catch {
      // already exited
    }
  }
  // Wait up to 3s for graceful shutdown of wrangler/workerd/esbuild grandchildren
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const alivePgid = verifiedPgid && isPidAlive(verifiedPgid);
    const aliveListeners = listenersOnPort(cfg.appPort).length > 0;
    if (!alivePgid && !aliveListeners) break;
    await sleep(250);
  }
  if (verifiedPgid) {
    try {
      process.kill(-verifiedPgid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  if (appPgid) {
    try {
      fs.unlinkSync(cfg.paths.appPgid);
    } catch {
      // ignore
    }
  }
  // Identity-scoped orphan sweep: reap any remaining opennextjs-cloudflare / wrangler / workerd / esbuild
  // belonging specifically to THIS repoRoot (anchored so sibling dirs like repoRoot-v2 are untouched).
  const repoEscaped = cfg.repoRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const orphans = (
    listProcsByRegex(new RegExp(`${repoEscaped}(?:/|\\s|$).*(opennextjs-cloudflare|wrangler|workerd|@esbuild)`, 'i')) ||
    []
  ).filter(
    (p) =>
      p.pid !== process.pid &&
      p.pid !== process.ppid &&
      !/\b(cashclaw-metal\.mjs|pgrep|grep)\b/.test(p.command),
  );
  for (const p of orphans) {
    try {
      process.kill(p.pid, 'SIGTERM');
      console.log(`[cashclaw-metal] reaped orphan app-plane process (pid ${p.pid})`);
    } catch {
      // ignore
    }
  }
  if (orphans.length > 0) {
    await sleep(500);
    for (const p of orphans) {
      if (isPidAlive(p.pid)) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }
}

async function startApp(cfg, { quiet = false } = {}) {
  const workerJs = path.join(cfg.repoRoot, '.open-next', 'worker.js');
  if (!fs.existsSync(workerJs)) {
    throw new Error(`.open-next/worker.js missing — run \`npm run build:worker\` in ${cfg.repoRoot} first.`);
  }
  const running = listProcsByRegex(new RegExp(`local-app-runner\\.mjs\\b.*--port\\s+${cfg.appPort}\\b`));
  if (running === null) {
    throw new Error(`ps failed after 3 attempts — cannot verify whether an app runner is already running on :${cfg.appPort}; refusing to spawn (fail closed).`);
  }
  if (running.length > 0 && (await probeAppHealth(cfg))) {
    if (!quiet) console.log(`[cashclaw-metal] app already running on :${cfg.appPort} (pid ${running[0].pid})`);
    return running[0].pid;
  }
  if (running.length > 0) {
    console.log(`[cashclaw-metal] unhealthy app runner(s) detected on :${cfg.appPort}; reaping process tree before restart`);
    await killAppProcessTree(cfg);
  }
  const args = [
    cfg.paths.appRunner,
    '--port', String(cfg.appPort),
    '--repo-root', cfg.repoRoot,
    '--state-dir', cfg.stateDir,
  ];
  const child = spawnDetached(process.execPath, ['--no-warnings', ...args], { logFile: cfg.paths.appLog, cwd: cfg.repoRoot });
  writeSecureFile(cfg.paths.appPid, `${child.pid}\n`);
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    if (!isPidAlive(child.pid)) {
      throw new Error(`app runner exited during boot.\n--- app.log tail ---\n${tailFile(cfg.paths.appLog, 30)}`);
    }
    if (await probeAppHealth(cfg)) {
      if (!quiet) console.log(`[cashclaw-metal] app healthy on :${cfg.appPort} (pid ${child.pid})`);
      return child.pid;
    }
  }
  throw new Error(
    `app did not become healthy within 60s.\n--- app.log tail ---\n${tailFile(cfg.paths.appLog, 30)}`,
  );
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchTickerProcsForConfig(procs, cfg, pidFromFile = null) {
  if (!Array.isArray(procs)) return null;
  const stateDirRe = cfg.stateDir ? new RegExp(`--state-dir\\s+${escapeRegex(cfg.stateDir)}(?:\\s|$)`) : null;
  const dbPathRe = cfg.binhPhapDb ? new RegExp(`--db-path\\s+${escapeRegex(cfg.binhPhapDb)}(?:\\s|$)`) : null;
  const tickerScriptRe = cfg.paths?.tickerScript ? new RegExp(`${escapeRegex(cfg.paths.tickerScript)}\\b`) : null;
  const repoAnchoredRe = cfg.repoRoot ? new RegExp(`${escapeRegex(cfg.repoRoot)}(?:/|\\s|$)`) : null;
  return procs.filter((p) => {
    if (pidFromFile && p.pid === pidFromFile) return true;
    const cmd = String(p.command || '');
    if (stateDirRe && stateDirRe.test(cmd)) return true;
    if (dbPathRe && dbPathRe.test(cmd)) return true;
    if (tickerScriptRe && tickerScriptRe.test(cmd)) return true;
    if (repoAnchoredRe && repoAnchoredRe.test(cmd)) return true;
    return false;
  });
}

function findRunningTickerProcs(cfg) {
  const all = listProcsByRegex(/(?:paper-bot-daemon|local-cron-ticker)\.mjs\b/);
  if (all === null) return null;
  const pidFromFile = cfg.paths?.tickerPid ? readPidFile(cfg.paths.tickerPid) : null;
  return matchTickerProcsForConfig(all, cfg, pidFromFile);
}

async function startTicker(cfg, { quiet = false } = {}) {
  // Match existing paper-bot-daemon.mjs processes by ticker.pid and/or
  // --state-dir / --db-path rather than only the versioned SCRIPT_DIR path so
  // release upgrades never leave an older release's daemon mutating SQLite
  // alongside the new release.
  const running = findRunningTickerProcs(cfg);
  if (running === null) {
    throw new Error('ps failed after 3 attempts — cannot verify whether a ticker is already running; refusing to spawn (fail closed).');
  }
  const currentScriptRe = new RegExp(`${escapeRegex(cfg.paths.tickerScript)}\\b`);
  if (running.length > 0) {
    const allCurrentRelease = running.every((p) => currentScriptRe.test(String(p.command || '')));
    // Guard against stale heartbeat false-positives: a live ticker refreshes
    // ticker-heartbeat.json every tick (<= interval + tick timeout). If the heartbeat
    // is missing or older than 2x interval, the match is not a functioning ticker.
    let hb = null;
    try {
      hb = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'ticker-heartbeat.json'), 'utf8'));
    } catch {
      hb = null;
    }
    const fresh = hb && Date.now() - Number(hb.lastTickMs || hb.startedAtMs || 0) < 700_000;
    if (fresh && allCurrentRelease && running.length === 1) {
      if (!quiet) console.log(`[cashclaw-metal] ticker already running (pid ${running[0].pid})`);
      return running[0].pid;
    }
    const reason = !allCurrentRelease
      ? 'running from a different release path — upgrading'
      : running.length > 1
        ? `duplicate ticker instances (${running.map((p) => p.pid).join(', ')}) — consolidating`
        : 'stale heartbeat — restarting';
    console.log(`[cashclaw-metal] ticker pid ${running[0].pid} ${reason}`);
    for (const p of running) {
      try {
        process.kill(p.pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && running.some((p) => isPidAlive(p.pid))) {
      await sleep(100);
    }
    for (const p of running) {
      if (isPidAlive(p.pid)) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }
  const tickerApiKeyFile = resolveTickerApiKeyFile(cfg);
  const args = [
    cfg.paths.tickerScript,
    '--repo-root', cfg.repoRoot,
    '--db-path', cfg.binhPhapDb,
    '--interval-sec', '30',
    '--advisor-interval-sec', '1200',
    '--gateway-port', String(cfg.gatewayPort),
    '--api-key-file', tickerApiKeyFile,
    '--state-dir', cfg.stateDir,
  ];
  const child = spawnDetached(process.execPath, ['--no-warnings', ...args], {
    logFile: cfg.paths.tickerLog,
    cwd: cfg.dataHome,
    env: {
      CASHCLAW_REPO_ROOT: cfg.repoRoot,
      CASHCLAW_DATA_HOME: cfg.dataHome,
      CASHCLAW_STATE_DIR: cfg.stateDir,
      CASHCLAW_BINH_PHAP_DB: cfg.binhPhapDb,
    },
  });
  writeSecureFile(cfg.paths.tickerPid, `${child.pid}\n`);
  if (!quiet) console.log(`[cashclaw-metal] paper bot daemon started (pid ${child.pid}, 30s tick + 20m Qwen4 regime advisor)`);
  return child.pid;
}

function isAppPlaneEnabled(opts = {}) {
  return Boolean(opts.withApp || process.env.CASHCLAW_WITH_APP === '1');
}

async function cmdStart(cfg, opts = {}) {
  ensureSecureDir(cfg.dataHome);
  ensureSecureDir(cfg.stateDir);
  touchNeverIndex(cfg.dataHome, false);
  ensureApiKey(cfg);

  // Start lock — gateway refuses to wake the backend while a start is in flight.
  writeSecureFile(cfg.paths.startLock, `${JSON.stringify({ pid: process.pid, ts: Date.now() })}\n`);
  try {
    const backend = await detectBackendMode(cfg);
    let pid = backend.pid;
    if (backend.mode === 'unknown') {
      throw new Error(
        `Backend state UNKNOWN on :${cfg.backendPort} (ps failed after 3 attempts). Refusing to boot or attach (fail closed); retry when the machine is less loaded.`,
      );
    }
    if (backend.mode === 'down') {
      // Attach-only: never spawn a second llama on :8090. The shared QuantKit
      // backend owns :8090; CashClaw only attaches. Log and continue — the
      // gateway will surface the backend as down to the operator.
      console.log(`[cashclaw-metal] backend :${cfg.backendPort} down — attach-only, not booting llama`);
    } else {
      console.log(
        `[cashclaw-metal] backend ${backend.mode} on :${cfg.backendPort} (pid ${backend.pid}, RSS ${backend.rssGb.toFixed(1)} GB, healthy=${backend.healthy}) — not spawning a second model`,
      );
    }
    if (opts.backendOnly) {
      console.log(`[cashclaw-metal] backend-only start complete (pid ${pid})`);
      return;
    }

    const upstreamTokenFile = upstreamTokenFileFor(cfg, backend.mode);
    const withApp = isAppPlaneEnabled(opts);
    const gwMode = resolveGatewayMode(cfg);
    if (gwMode.standalone) {
      await startGateway(cfg, upstreamTokenFile);
    } else {
      const gwHealthy = await probeGatewayHealth(cfg);
      if (gwHealthy) {
        console.log(`[cashclaw-metal] gateway :${cfg.gatewayPort} attached (shared QuantKit gateway healthy — not spawning/restarting)`);
      } else {
        console.warn(`[cashclaw-metal] gateway :${cfg.gatewayPort} degraded (attach-only mode — shared gateway not healthy, not spawning)`);
      }
    }
    if (withApp) {
      await startApp(cfg);
    }
    await startTicker(cfg);
    console.log(
      '[cashclaw-metal] stack up: gateway :%d -> backend :%d (%s) | app %s | daemon 30s',
      cfg.gatewayPort,
      cfg.backendPort,
      backend.mode,
      withApp ? `:${cfg.appPort}` : 'off (terminal-only)',
    );
    // Reboot-proofing: if the launchd agent is installed, make sure it is loaded
    // (no-op when already loaded). The supervise loop it runs is idempotent.
    ensureLaunchAgentLoaded(cfg);
  } finally {
    try {
      fs.unlinkSync(cfg.paths.startLock);
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// supervise — foreground loop run by launchd (com.cashclaw.metal, KeepAlive).
// Ensures backend (attach-or-boot), gateway, app and ticker every 30s.
// ---------------------------------------------------------------------------
async function cmdSupervise(cfg) {
  ensureSecureDir(cfg.dataHome);
  ensureSecureDir(cfg.stateDir);
  // Finding 7: publish our pid so `cmdStop` can wait for this loop to FULLY
  // exit before killing children — an in-flight iteration (e.g. a 60s startApp
  // health wait) would otherwise spawn new processes after the stop sweep.
  writeSecureFile(cfg.paths.supervisePid, `${process.pid}\n`);
  let stopping = false;
  const onSignal = () => {
    stopping = true;
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  console.log(`[cashclaw-metal] supervise loop started (pid ${process.pid}, attach-only check every 30s)`);
  try {
    while (!stopping) {
      try {
        const backend = await detectBackendMode(cfg);
        if (backend.mode === 'unknown') {
          console.error('[cashclaw-metal] supervise: backend state unknown (ps failed) — skipping iteration');
        } else {
          if (backend.mode === 'down') {
            // Attach-only: never spawn a second llama on :8090. Log and continue
            // supervising app/ticker/hud so paper trading stays decoupled from LLM availability.
            console.log(`[cashclaw-metal] supervise: backend :${cfg.backendPort} down — attach-only, not booting llama`);
          }
          if (stopping) continue;
          const gwMode = resolveGatewayMode(cfg);
          if (gwMode.standalone) {
            const mode = (await detectBackendMode(cfg)).mode;
            const upstreamTokenFile = upstreamTokenFileFor(cfg, mode);
            await startGateway(cfg, upstreamTokenFile, { quiet: true });
          } else {
            const gwHealthy = await probeGatewayHealth(cfg);
            if (!gwHealthy) {
              console.warn(`[cashclaw-metal] supervise: gateway :${cfg.gatewayPort} degraded (attach-only mode — not spawning)`);
            }
          }
          if (stopping) continue;
          if (isAppPlaneEnabled()) {
            await startApp(cfg, { quiet: true });
            if (stopping) continue;
          }
          await startTicker(cfg, { quiet: true });
          if (stopping) continue;
          await cmdHud(cfg, { quiet: true });
        }
      } catch (err) {
        console.error(`[cashclaw-metal] supervise iteration failed: ${err?.message || err}`);
      }
      for (let i = 0; i < 30 && !stopping; i++) await sleep(1000);
    }
  } finally {
    try {
      fs.unlinkSync(cfg.paths.supervisePid);
    } catch {
      // ignore
    }
  }
  console.log('[cashclaw-metal] supervise loop exiting (signal received)');
}

function killPidFile(cfg, pidFile, label, commandRe) {
  const pid = readPidFile(pidFile);
  const candidates = [];
  if (pid && isPidAlive(pid)) candidates.push(pid);
  if (candidates.length === 0) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
    return false;
  }
  let signaled = false;
  for (const candidate of candidates) {
    if (commandRe) {
      const procs = listProcsByRegex(commandRe);
      if (procs === null) {
        console.warn(`[cashclaw-metal] ps failed — cannot verify ${label} pid ${candidate} identity; skipping kill (fail closed)`);
        continue;
      }
      if (!procs.some((p) => p.pid === candidate)) {
        console.log(`[cashclaw-metal] ${label} pid ${candidate} no longer matches ${label} command; skipping kill (PID reuse guard)`);
        continue;
      }
    }
    try {
      process.kill(candidate, 'SIGTERM');
      signaled = true;
      console.log(`[cashclaw-metal] stopped ${label} (pid ${candidate})`);
    } catch {
      // ignore
    }
  }
  try {
    fs.unlinkSync(pidFile);
  } catch {
    // ignore
  }
  return signaled;
}

function listenersOnPort(port) {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

async function cmdStop(cfg) {
  // Order: launchd agent -> WAIT for supervise exit -> ticker -> app -> gateway -> backend
  // (backend ONLY if we booted it).
  // Bootout first: KeepAlive would otherwise resurrect the supervise loop (and the
  // stack it ensures) while we are killing components.
  if (launchdJobLoaded()) {
    launchdBootout();
    console.log(`[cashclaw-metal] launchd agent ${LAUNCHD_LABEL} booted out`);
  }

  // Finding 7: bootout only SIGNALS supervise; an in-flight iteration (e.g. a 60s
  // startApp health wait) can still spawn children. Wait for the supervise process
  // to actually exit before killing anything, so the sweeps below see the final
  // process set.
  const supervisePid = readPidFile(cfg.paths.supervisePid);
  if (supervisePid && isPidAlive(supervisePid)) {
    console.log(`[cashclaw-metal] waiting for supervise (pid ${supervisePid}) to exit before sweeping...`);
    const deadline = Date.now() + 100_000;
    while (isPidAlive(supervisePid) && Date.now() < deadline) await sleep(500);
    if (isPidAlive(supervisePid)) {
      console.warn(`[cashclaw-metal] supervise pid ${supervisePid} still alive after 100s — proceeding anyway`);
    }
  }

  const stoppedTickerPids = [];
  const tickerPidFromFile = readPidFile(cfg.paths.tickerPid);
  if (killPidFile(cfg, cfg.paths.tickerPid, 'ticker', /(?:paper-bot-daemon|local-cron-ticker)\.mjs\b/) && tickerPidFromFile) {
    stoppedTickerPids.push(tickerPidFromFile);
  }
  for (const p of findRunningTickerProcs(cfg) || []) {
    if (stoppedTickerPids.includes(p.pid)) continue;
    try {
      process.kill(p.pid, 'SIGTERM');
      stoppedTickerPids.push(p.pid);
      console.log(`[cashclaw-metal] stopped ticker (pid ${p.pid})`);
    } catch {
      // ignore
    }
  }
  if (stoppedTickerPids.length > 0) {
    const tickerDeadline = Date.now() + 5000;
    while (Date.now() < tickerDeadline && stoppedTickerPids.some((pid) => isPidAlive(pid))) {
      await sleep(200);
    }
    for (const pid of stoppedTickerPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }
  await killAppProcessTree(cfg);

  // Final identity-gated listener check on :8787 (non-app-plane servers survive).
  for (const pid of listenersOnPort(cfg.appPort)) {
    let command = '';
    try {
      command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      continue; // pid gone or unresolvable — do not kill blind
    }
    if (!/local-app-runner|opennextjs-cloudflare|workerd/i.test(command)) {
      console.log(
        `[cashclaw-metal] leaving non-app-plane listener on :${cfg.appPort} alone (pid ${pid}: ${command.slice(0, 80)})`,
      );
      continue;
    }
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`[cashclaw-metal] reaped orphan app-plane listener on :${cfg.appPort} (pid ${pid})`);
    } catch {
      // ignore
    }
  }

  const gwMode = resolveGatewayMode(cfg);
  let gatewayStopped = false;
  if (gwMode.standalone) {
    gatewayStopped = killPidFile(cfg, cfg.paths.gatewayPid, 'gateway', /metal-gateway\.mjs\b/);
    const gwProcs = findRunningGatewayPids(cfg.gatewayPort);
    for (const p of gwProcs || []) {
      try {
        process.kill(p.pid, 'SIGTERM');
        gatewayStopped = true;
      } catch {
        // ignore
      }
    }
  } else {
    console.log(`[cashclaw-metal] gateway :${cfg.gatewayPort} is ATTACH-ONLY — left untouched`);
  }

  const owner = readOwnership(cfg);
  if (owner?.mode === 'booted' && isPidAlive(owner.pid)) {
    const procs = listProcsByRegex(new RegExp(String.raw`llama(\s|-)serve\b.*--port\s+${cfg.backendPort}\b`));
    if (procs === null) {
      // ps failed — cannot verify the pid's identity. Fail closed: leave the
      // backend running and KEEP the ownership lockfile for a later stop retry.
      console.warn(
        `[cashclaw-metal] ps failed — cannot verify backend pid ${owner.pid} identity; leaving it running and keeping the ownership lockfile`,
      );
    } else {
      if (procs.some((p) => p.pid === owner.pid)) {
        try {
          process.kill(owner.pid, 'SIGTERM');
          console.log(`[cashclaw-metal] stopped booted backend (pid ${owner.pid})`);
        } catch {
          // ignore
        }
      }
      clearOwnership(cfg);
      try {
        fs.unlinkSync(cfg.paths.llamaPid);
      } catch {
        // ignore
      }
    }
  } else {
    const mode = await detectBackendMode(cfg);
    if (mode.mode === 'attached') {
      console.log(`[cashclaw-metal] backend :${cfg.backendPort} is ATTACHED (PolyKit pid ${mode.pid}) — left untouched`);
    } else if (mode.mode === 'unknown') {
      console.warn(`[cashclaw-metal] backend state unknown (ps failed) — nothing killed on :${cfg.backendPort}`);
    }
  }
  if (gwMode.standalone && !gatewayStopped) console.log('[cashclaw-metal] gateway was not running');
  console.log('[cashclaw-metal] stop complete');
}
// ---------------------------------------------------------------------------
// Local D1 status
// ---------------------------------------------------------------------------
function findD1Sqlite(cfg) {
  if (process.env.CASHCLAW_D1_SQLITE) return process.env.CASHCLAW_D1_SQLITE;
  try {
    const files = fs
      .readdirSync(cfg.d1StateDir)
      .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite');
    if (!files.length) return null;
    files.sort(
      (a, b) =>
        fs.statSync(path.join(cfg.d1StateDir, b)).mtimeMs - fs.statSync(path.join(cfg.d1StateDir, a)).mtimeMs,
    );
    return path.join(cfg.d1StateDir, files[0]);
  } catch {
    return null;
  }
}

async function d1Status(cfg) {
  const sqlite = findD1Sqlite(cfg);
  if (!sqlite) {
    return { sqlite: null, ok: false, error: 'no local D1 sqlite found — run `cashclaw-metal d1 migrate`' };
  }
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(sqlite, { readOnly: true });
    try {
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n;
      let leaseRows = -1;
      try {
        leaseRows = db.prepare('SELECT count(*) AS n FROM scheduler_bot_leases').get().n;
      } catch {
        leaseRows = -1;
      }
      return { sqlite, ok: true, tables, leaseRows, leasesTable: leaseRows >= 0 };
    } finally {
      db.close();
    }
  } catch (err) {
    return { sqlite, ok: false, error: String(err?.message || err) };
  }
}

// ---------------------------------------------------------------------------
// status / hud
// ---------------------------------------------------------------------------
async function collectStatus(cfg) {
  const backend = await detectBackendMode(cfg);
  const gatewayUp = await probeGatewayHealth(cfg);
  const gwProcs = findRunningGatewayPids(cfg.gatewayPort) || [];
  let gwMetrics = null;
  if (gatewayUp) {
    try {
      gwMetrics = (await httpRequestJson(`http://127.0.0.1:${cfg.gatewayPort}/gateway/metrics`, { timeoutMs: 3000 })).body;
    } catch {
      gwMetrics = null;
    }
  }
  const appUp = await probeAppHealth(cfg);
  const appProcs = listProcsByRegex(/local-app-runner\.mjs\b/) || [];
  const tickerProcs = findRunningTickerProcs(cfg) || [];
  let heartbeat = null;
  try {
    heartbeat = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'ticker-heartbeat.json'), 'utf8'));
  } catch {
    heartbeat = null;
  }
  const d1 = await d1Status(cfg);
  const launchd = {
    installed: fs.existsSync(launchAgentPlistPath()),
    loaded: launchdJobLoaded(),
  };
  return {
    ts: new Date().toISOString(),
    backend,
    gateway: { up: gatewayUp, pid: gwProcs[0]?.pid ?? null, metrics: gwMetrics },
    app: { up: appUp, pid: appProcs[0]?.pid ?? null },
    ticker: { alive: tickerProcs.length > 0, pid: tickerProcs[0]?.pid ?? null, heartbeat },
    d1,
    launchd,
  };
}

function fmtStatusLines(s) {
  const lines = [];
  const b = s.backend;
  lines.push(
    `  backend         ${b.mode.toUpperCase().padEnd(9)} pid ${b.pid ?? '-'}  RSS ${b.rssGb ? `${b.rssGb.toFixed(1)} GB` : '-'}  healthy=${b.healthy}`,
  );
  const g = s.gateway;
  const m = g.metrics || {};
  lines.push(
    `  gateway         ${g.up ? 'UP' : 'DOWN'}        pid ${g.pid ?? '-'}  reqs ${m.requestsTotal ?? 0}  msgs ${m.messagesTotal ?? 0}  kvHit ${m.kvCacheHitPct != null ? `${m.kvCacheHitPct}%` : '-'}  429/503/504 ${m.status429 ?? 0}/${m.status503 ?? 0}/${m.status504 ?? 0}`,
  );
  lines.push(`  app               ${s.app.up ? 'UP' : 'DOWN'}        pid ${s.app.pid ?? '-'}`);
  const t = s.ticker;
  const hb = t.heartbeat || {};
  const ageSec = hb.lastTickMs ? Math.round((Date.now() - hb.lastTickMs) / 1000) : null;
  lines.push(
    `  ticker          ${t.alive ? 'alive' : 'DOWN'}      pid ${t.pid ?? '-'}  last tick ${ageSec != null ? `${ageSec}s ago` : 'never'}  failures ${hb.consecutiveFailures ?? 0}  ticks ${hb.ticks ?? 0}`,
  );
  const d = s.d1;
  lines.push(
    `  d1 local        ${d.ok ? 'ok' : 'MISSING'}       tables ${d.tables ?? '-'}  leases ${d.leaseRows >= 0 ? `${d.leaseRows} rows` : d.ok ? 'NO TABLE — run d1 migrate' : d.error || 'n/a'}`,
  );
  if (s.launchd) {
    lines.push(`  launchd         ${s.launchd.loaded ? 'loaded' : s.launchd.installed ? 'installed, NOT loaded' : 'not installed'} (${LAUNCHD_LABEL})`);
  }
  return lines;
}

export function probeTcpPort(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function checkCloudflaredSocks5(port = 1080, host = '127.0.0.1') {
  const listening = await probeTcpPort(host, port, 1000);
  return {
    ok: listening,
    host,
    port,
    detail: listening
      ? `${host}:${port} listening (cloudflared SOCKS5 proxy active)`
      : `${host}:${port} not listening (optional SOCKS5 proxy offline)`,
  };
}

export function emitStatusTelemetry(cfg, statusObj, { telemetryFile } = {}) {
  let bp = null;
  try {
    bp = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'binh-phap-telemetry.json'), 'utf8'));
  } catch {
    bp = null;
  }
  const hb = statusObj?.ticker?.heartbeat || {};
  const tickerAlive = Boolean(statusObj?.ticker?.alive);
  const derivedStatus = !tickerAlive
    ? 'down'
    : hb.lastStatus || 'ok';
  return emitFleetTelemetry(
    {
      status: derivedStatus,
      pid: statusObj?.ticker?.pid ?? hb.pid ?? null,
      tickCount: hb.ticks ?? 0,
      mtmPnl: bp?.openMtmUsd ?? 0,
      drawdownPct: bp?.mtmDdPct ?? 0,
      posture: bp?.posture || hb.posture || 'CHINH_CHIEN',
      regime: hb.regime || 'ranging',
      equityUsd: bp?.equityUsd ?? null,
      updatedAtMs: hb.lastTickMs || bp?.updatedAtMs || Date.now(),
    },
    { telemetryFile },
  );
}

async function cmdStatus(cfg, opts = {}) {
  const s = await collectStatus(cfg);
  if (opts.emitTelemetry) {
    emitStatusTelemetry(cfg, s);
  }
  if (opts.json) {
    console.log(JSON.stringify(s, null, 2));
    return;
  }
  console.log(`[cashclaw-metal] status @ ${s.ts}`);
  for (const line of fmtStatusLines(s)) console.log(line);
}

async function renderHudFrame(cfg, { filter = 'ALL' } = {}) {
  const s = await collectStatus(cfg);
  const b = s.backend;
  const g = s.gateway;
  const t = s.ticker;
  const hb = t.heartbeat || {};
  const ageSec = hb.lastTickMs ? Math.round((Date.now() - hb.lastTickMs) / 1000) : null;
  const appTag = s.app.up ? 'up' : isAppPlaneEnabled() ? 'dn' : 'off';
  const statuslineText = [
    `cashclaw ${g.up ? 'GW:up' : 'GW:dn'} ${b.mode === 'attached' ? 'LLM:attach' : b.mode === 'booted' ? 'LLM:own' : 'LLM:dn'} app:${appTag} tick:${t.alive ? (ageSec != null ? `${ageSec}s` : 'idle') : 'dn'} d1:${s.d1.ok ? 'ok' : 'no'}`,
    '',
    ...fmtStatusLines(s),
    '',
  ].join('\n');
  writeSecureFile(cfg.paths.hud, statuslineText);
  const cockpitDbPath = fs.existsSync(cfg.binhPhapDb) ? cfg.binhPhapDb : findD1Sqlite(cfg);
  const d1Snap = readD1CockpitSnapshot(cockpitDbPath);
  const logLines = readTickerLogTail(cfg.paths.tickerLog, filter, 6);
  let regimeInfo = null;
  try {
    regimeInfo = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'regime-advisor.json'), 'utf8'));
  } catch {
    regimeInfo = null;
  }
  let binhPhap = null;
  try {
    binhPhap = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, 'binh-phap-telemetry.json'), 'utf8'));
  } catch {
    binhPhap = null;
  }
  return renderCashClawTopHud({
    status: s,
    d1Snap,
    logLines,
    filter,
    appEnabled: isAppPlaneEnabled(),
    regimeInfo,
    binhPhap,
  });
}

async function cmdHud(cfg, { quiet = false, watch = false } = {}) {
  if (!watch) {
    const frame = await renderHudFrame(cfg);
    if (!quiet) console.log(frame);
    return;
  }
  const FILTERS = ['ALL', 'TICKS', 'ERR'];
  let filterIdx = 0;
  let stopped = false;
  let refreshNow = false;
  const restoreTty = () => {
    process.stdout.write('\x1b[?25h');
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
  };
  const stop = () => {
    stopped = true;
    restoreTty();
  };
  const onData = (chunk) => {
    const key = chunk.toString('utf8');
    if (key === 'q' || key === 'Q' || key === '\u0003') {
      stop();
    } else if (key === 'f' || key === 'F') {
      filterIdx = (filterIdx + 1) % FILTERS.length;
      refreshNow = true;
    } else if (key === ' ') {
      refreshNow = true;
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', onData);
    } catch { /* non-fatal */ }
  }
  process.stdout.write('\x1b[?25l');
  try {
    while (!stopped) {
      refreshNow = false;
      const frame = await renderHudFrame(cfg, { filter: FILTERS[filterIdx] });
      process.stdout.write(`\x1b[2J\x1b[H${frame}\n`);
      for (let i = 0; i < 30 && !stopped && !refreshNow; i++) await sleep(100);
    }
  } finally {
    restoreTty();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (process.stdin.isTTY) {
      process.stdin.removeListener('data', onData);
      process.stdin.pause();
    }
  }
}

// ---------------------------------------------------------------------------
// d1 verb
// ---------------------------------------------------------------------------
function cmdD1(cfg, sub) {
  if (sub === 'migrate') {
    console.log('[cashclaw-metal] applying migrations to LOCAL Miniflare D1 (never --remote)...');
    const res = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'cashclaw-db', '--local'], {
      cwd: cfg.repoRoot,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      console.error('[cashclaw-metal] wrangler d1 migrations apply --local failed');
      process.exitCode = res.status || 1;
      return;
    }
    cmdD1(cfg, 'preflight');
    return;
  }
  if (sub === 'preflight') {
    const sqlite = findD1Sqlite(cfg);
    if (!sqlite) {
      console.error('[cashclaw-metal] no local D1 sqlite found — run `cashclaw-metal d1 migrate` first');
      process.exitCode = 1;
      return;
    }
    const res = spawnSync(
      process.execPath,
      [path.join(cfg.repoRoot, 'scripts', 'd1-schema-diff.mjs'), 'preflight', sqlite, 'migrations'],
      { cwd: cfg.repoRoot, stdio: 'inherit' },
    );
    process.exitCode = res.status ?? 1;
    return;
  }
  if (sub === 'status') {
    d1Status(cfg).then((d) => {
      console.log(JSON.stringify(d, null, 2));
      if (!d.ok) process.exitCode = 1;
    });
    return;
  }
  console.error('Usage: cashclaw-metal d1 migrate|preflight|status');
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// doctor / setup / gate / bench / ui
// ---------------------------------------------------------------------------
async function cmdDoctor(cfg, opts = {}) {
  const checks = [];
  const add = (name, ok, detail, level = 'fail') => checks.push({ name, ok, detail, level: ok ? 'ok' : level });

  const hw = detectAppleHardware(cfg.repoRoot);
  add('apple-silicon', hw.isAppleSilicon, `${hw.chipBrand} (${hw.platform}/${hw.arch})`);
  add('ram', hw.totalRamGb >= 24, `${hw.totalRamGb} GB unified`, hw.totalRamGb < 48 ? 'warn' : 'fail');

  const backend = await detectBackendMode(cfg);
  const llamaBin = resolveLlamaBin(cfg);
  const modelPath = (() => {
    try {
      return resolveModelPath(cfg);
    } catch {
      return null;
    }
  })();
  const jinja = resolveJinjaPath(cfg);
  if (backend.mode !== 'down') {
    add('backend-attach', backend.healthy, `llama :${cfg.backendPort} ${backend.mode} pid ${backend.pid} healthy=${backend.healthy}`, 'warn');
    add('llama-bin', Boolean(llamaBin), llamaBin || 'not found (ok while attached)', 'warn');
    add('model', Boolean(modelPath), modelPath || 'not found (ok while attached)', 'warn');
  } else {
    add('llama-bin', Boolean(llamaBin), llamaBin || 'llama-server/llama not on PATH');
    add('model', Boolean(modelPath), modelPath || `no GGUF under ${cfg.modelDir} / ${cfg.legacyModelDir}`);
  }
  add('jinja-template', Boolean(jinja), jinja || 'qwen4_claude_code.jinja not found', backend.mode === 'down' ? 'fail' : 'warn');

  const plan = computeMetalServerPlan(hw, { host: '127.0.0.1', port: cfg.backendPort, modelPath: modelPath || '' });
  add('disk', hw.freeDiskGb == null || plan.minDiskGb == null || hw.freeDiskGb >= plan.minDiskGb, `free ${hw.freeDiskGb ?? '?'} GB, need >= ${plan.minDiskGb ?? '?'} GB`, 'warn');
  add('node-version', Number(process.versions.node.split('.')[0]) >= 22, `node ${process.versions.node} (node:sqlite needs >= 22)`);

  const workerJs = path.join(cfg.repoRoot, '.open-next', 'worker.js');
  add('worker-build', fs.existsSync(workerJs), workerJs, 'warn');
  add('wrangler', fs.existsSync(path.join(cfg.repoRoot, 'node_modules', '.bin', 'wrangler')), 'node_modules/.bin/wrangler', 'warn');

  const d1 = await d1Status(cfg);
  add('d1-local', d1.ok && d1.leasesTable, d1.ok ? `${d1.tables} tables, leases ${d1.leaseRows} rows` : d1.error || 'missing', d1.ok ? 'fail' : 'warn');
  add('binh-phap-db', fs.existsSync(cfg.binhPhapDb), cfg.binhPhapDb, 'warn');

  const socks5 = await checkCloudflaredSocks5(cfg.cloudflaredPort);
  add('cloudflared-socks5', socks5.ok, socks5.detail, 'warn');

  add('api-key', fs.existsSync(cfg.apiKeyFile), cfg.apiKeyFile, 'warn');
  const deskCheck = verifyDeskSettings(cfg);
  add('desk-settings', deskCheck.ok, deskCheck.detail, 'fail');
  const hasValidRoot =
    Boolean(cfg.repoRoot) &&
    (fs.existsSync(path.join(cfg.repoRoot, 'RELEASE_META.json')) ||
      fs.existsSync(path.join(cfg.repoRoot, 'wrangler.jsonc')));
  add('repo-root', hasValidRoot, cfg.repoRoot);

  const fails = checks.filter((c) => !c.ok && c.level === 'fail');
  const warns = checks.filter((c) => !c.ok && c.level === 'warn');
  if (opts.json) {
    console.log(JSON.stringify({ hw, plan: { tier: plan.tier, recommendedQuant: plan.recommendedQuant }, checks, fails: fails.length, warns: warns.length }, null, 2));
  } else {
    console.log(`[cashclaw-metal] doctor — ${hw.chipBrand}, ${hw.totalRamGb} GB RAM, tier ${plan.tier}`);
    for (const c of checks) {
      const mark = c.ok ? '[ok]  ' : c.level === 'warn' ? '[warn]' : '[fail]';
      console.log(`  ${mark} ${c.name}: ${c.detail}`);
    }
    console.log(`  => ${fails.length} fail, ${warns.length} warn`);
  }
  if (fails.length > 0) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Kit install (Phase 2): delegate packaging to `ak kit` (no bespoke installer).
// The kit content lives at <repo>/kits/cashclaw; it is installed into the
// ISOLATED desk config home <dataHome>/claude-config via AGENTKIT_CLAUDE_HOME
// (install-time var read by `ak kit`) so the real ~/.claude is never touched.
// Claude Code reads the isolated home at RUNTIME via CLAUDE_CONFIG_DIR —
// launch desk sessions with:
//   CLAUDE_CONFIG_DIR=~/.local/share/cashclaw-metal/claude-config claude
// ---------------------------------------------------------------------------
function kitDirFor(cfg) {
  return path.join(cfg.repoRoot, 'kits', 'cashclaw');
}

function installKit(cfg) {
  const kitDir = kitDirFor(cfg);
  const kitsDir = path.join(cfg.repoRoot, 'kits');
  if (!fs.existsSync(path.join(kitDir, 'kit.yaml'))) {
    console.warn(`[cashclaw-metal] kit not found at ${kitDir} — skipping kit install`);
    return { ok: false, skipped: true };
  }
  const akBin = whichSync('ak', [cfg.binDir]);
  if (!akBin) {
    console.warn('[cashclaw-metal] `ak` CLI not found on PATH — skipping kit install (AgentKit not installed?)');
    return { ok: false, skipped: true };
  }
  const claudeHome = path.join(cfg.dataHome, 'claude-config');
  ensureSecureDir(claudeHome);
  const runAk = (args) => {
    try {
      return spawnSync(akBin, args, {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, AGENTKIT_CLAUDE_HOME: claudeHome },
      });
    } catch (err) {
      return { status: 1, stdout: '', stderr: err.message };
    }
  };
  // Converge: uninstall any previous install (best effort — harmless when
  // nothing is installed), then install fresh. `ak kit install --force` is
  // avoided because its stale-target reconcile is broken for local kits
  // (hashes paths that were never emitted).
  const receiptDir = path.join(HOME, '.agentkit', 'adapters', 'claude-code', 'cashclaw');
  if (fs.existsSync(receiptDir)) {
    runAk(['kit', 'uninstall', 'cashclaw', '--global', '--yes', '--json']);
  }
  console.log(`[cashclaw-metal] installing kit into isolated CLAUDE home: ${claudeHome}`);
  const res = runAk(['kit', 'install', 'cashclaw', '--local', '--kits-dir', kitsDir, '--global', '--yes', '--json']);
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  if (res.status !== 0) {
    console.warn(`[cashclaw-metal] kit install exited ${res.status}: ${out.slice(-400)}`);
    return { ok: false, skipped: false };
  }
  const guard = path.join(claudeHome, 'hooks', 'cc-paper-only-guard.cjs');
  const ok = fs.existsSync(guard);
  if (!ok) console.warn(`[cashclaw-metal] kit install reported success but ${guard} is missing`);
  return { ok, skipped: false };
}

/**
 * Converge isolated desk `<dataHome>/claude-config/settings.json` so EVERY hook
 * declared in `kits/cashclaw/hooks/hooks.json` (especially `cc-data-home-guard.cjs`)
 * AND the local gateway env (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
 * `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=85`, `NO_PROXY`, `CASHCLAW_STATE_DIR`,
 * `LIVE_TRADING_ENABLED=false`) + `statusLine` are atomically synced (0600).
 */
function syncDeskSettings(cfg, token) {
  const claudeHome = path.join(cfg.dataHome, 'claude-config');
  const hooksDstDir = path.join(claudeHome, 'hooks');
  ensureSecureDir(claudeHome);
  ensureSecureDir(hooksDstDir);

  const hooksSrcDir = path.join(kitDirFor(cfg), 'hooks');
  if (fs.existsSync(hooksSrcDir)) {
    for (const entry of fs.readdirSync(hooksSrcDir)) {
      if (!entry.endsWith('.cjs')) continue;
      fs.copyFileSync(path.join(hooksSrcDir, entry), path.join(hooksDstDir, entry));
      fs.chmodSync(path.join(hooksDstDir, entry), 0o700);
    }
  }

  const settingsPath = path.join(claudeHome, 'settings.json');
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (!settings || typeof settings !== 'object') settings = {};
  } catch {
    settings = {};
  }

  // Canonical hooks from kits/cashclaw/hooks/hooks.json (single source of truth)
  const hooksManifestPath = path.join(hooksSrcDir, 'hooks.json');
  if (fs.existsSync(hooksManifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(hooksManifestPath, 'utf8'));
    const converted = {};
    const nodeBin = process.execPath;
    for (const [eventName, groups] of Object.entries(manifest.hooks || {})) {
      converted[eventName] = (groups || []).map((g) => ({
        matcher: g.matcher,
        hooks: (g.hooks || []).map((h) => {
          const resolvedArgs = (h.args || []).map((a) =>
            String(a).replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, claudeHome),
          );
          const cmd =
            h.command === 'node' && resolvedArgs.length > 0
              ? `"${nodeBin}" ${resolvedArgs.map((a) => `"${a}"`).join(' ')}`
              : [h.command, ...resolvedArgs].join(' ');
          return { type: h.type || 'command', command: cmd };
        }),
      }));
    }
    settings.hooks = converted;
  }

  const prevEnv = settings.env && typeof settings.env === 'object' ? settings.env : {};
  settings.env = {
    ...prevEnv,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${cfg.gatewayPort}`,
    ANTHROPIC_AUTH_TOKEN: token,
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '85',
    NO_PROXY: '127.0.0.1,localhost',
    CASHCLAW_STATE_DIR: cfg.stateDir,
    LIVE_TRADING_ENABLED: 'false',
  };

  if (fs.existsSync(cfg.paths.statuslineScript)) {
    settings.statusLine = {
      type: 'command',
      command: `/bin/sh "${cfg.paths.statuslineScript}"`,
    };
  }

  writeSecureFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  return { ok: true, settingsPath };
}

function verifyDeskSettings(cfg) {
  const claudeHome = path.join(cfg.dataHome, 'claude-config');
  const settingsPath = path.join(claudeHome, 'settings.json');
  if (!fs.existsSync(settingsPath)) {
    return { ok: false, detail: `missing ${settingsPath} (run cashclaw-metal setup)` };
  }
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch (err) {
    return { ok: false, detail: `invalid JSON in ${settingsPath}: ${err?.message || err}` };
  }
  const missing = [];
  const rawHooks = JSON.stringify(settings.hooks || {});
  for (const requiredHook of [
    'cc-paper-only-guard.cjs',
    'cc-metal-relay.cjs',
    'cc-context-firewall.cjs',
    'cc-data-home-guard.cjs',
    'cc-quality-linter.cjs',
    'cc-session-brief.cjs',
  ]) {
    if (!rawHooks.includes(requiredHook)) missing.push(`hook:${requiredHook}`);
    if (!fs.existsSync(path.join(claudeHome, 'hooks', requiredHook))) missing.push(`file:${requiredHook}`);
  }
  const env = settings.env || {};
  const expectedUrl = `http://127.0.0.1:${cfg.gatewayPort}`;
  if (env.ANTHROPIC_BASE_URL !== expectedUrl) missing.push(`env:ANTHROPIC_BASE_URL!=${expectedUrl}`);
  if (!env.ANTHROPIC_AUTH_TOKEN) missing.push('env:ANTHROPIC_AUTH_TOKEN');
  if (!env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) missing.push('env:CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');
  if (missing.length > 0) {
    return { ok: false, detail: `drift detected (${missing.join(', ')}) — run cashclaw-metal setup` };
  }
  return { ok: true, detail: `synced (${expectedUrl}, autocompact=${env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE}%, all guards active)` };
}

function cmdSetup(cfg) {
  ensureSecureDir(cfg.dataHome);
  ensureSecureDir(cfg.stateDir);
  ensureSecureDir(path.join(cfg.dataHome, 'claude-config'));
  ensureSecureDir(path.join(cfg.dataHome, 'desk-workspace'));
  touchNeverIndex(cfg.dataHome);
  ensureGitExcludeNeverIndex(cfg.repoRoot);
  const token = ensureApiKey(cfg);
  const kit = installKit(cfg);
  const desk = syncDeskSettings(cfg, token);
  const launchd = installLaunchAgent(cfg);
  console.log('[cashclaw-metal] setup complete');
  console.log(`  data home : ${cfg.dataHome} (0700)`);
  console.log(`  api key   : ${cfg.apiKeyFile} (0600, ${token.length} chars — value never printed)`);
  console.log(`  state     : ${cfg.stateDir}`);
  console.log(
    `  kit       : ${kit.skipped ? 'SKIPPED (see warning above)' : kit.ok ? 'installed' : 'FAILED'} -> ${path.join(cfg.dataHome, 'claude-config')}`,
  );
  console.log(`  desk cfg  : ${desk.ok ? 'synced (0600, gateway + autocompact + all guards)' : 'FAILED'} -> ${desk.settingsPath}`);
  console.log(
    `  launchd   : ${launchd.skipped ? 'SKIPPED (template missing)' : launchd.ok ? `${LAUNCHD_LABEL} loaded (24/7 KeepAlive)` : 'FAILED (see warning above)'}`,
  );
  console.log(`  desk shell: CLAUDE_CONFIG_DIR=${path.join(cfg.dataHome, 'claude-config')} claude`);
  console.log('  next      : cashclaw-metal doctor && cashclaw-metal seed-bots --profile=A && cashclaw-metal start');
}

function cmdGate(cfg) {
  const res = spawnSync('npm', ['run', 'quality:gate'], { cwd: cfg.repoRoot, stdio: 'inherit' });
  process.exitCode = res.status ?? 1;
}

// ---------------------------------------------------------------------------
// bench — TTFT + decode tok/s through the local gateway (:8091 -> :8090)
// ---------------------------------------------------------------------------
async function benchOnce(cfg, token, maxTokens) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${cfg.gatewayPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: 'qwen4-local',
      messages: [{ role: 'user', content: 'Count from 1 to 30, one number per line. Nothing else.' }],
      max_tokens: maxTokens,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  if (!res.ok || !res.body) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      // ignore
    }
    throw new Error(`gateway responded ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  let ttftMs = null;
  let contentChunks = 0;
  let usageTokens = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.usage && typeof j.usage.completion_tokens === 'number') usageTokens = j.usage.completion_tokens;
      const delta = j.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta.length > 0) {
        if (ttftMs == null) ttftMs = Math.round(performance.now() - t0);
        contentChunks += 1;
      }
    }
  }
  const totalMs = Math.round(performance.now() - t0);
  const completionTokens = usageTokens ?? contentChunks;
  const decodeMs = ttftMs != null ? Math.max(1, totalMs - ttftMs) : totalMs;
  return {
    ttftMs,
    totalMs,
    completionTokens,
    tokenSource: usageTokens != null ? 'usage' : 'chunk-count',
    tokPerSec: Number(((completionTokens / decodeMs) * 1000).toFixed(1)),
  };
}

async function cmdBench(cfg, opts = {}) {
  const runs = Number.isInteger(opts.runs) && opts.runs > 0 ? opts.runs : 3;
  const maxTokens = Number.isInteger(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : 96;
  const token = readExpectedToken(cfg.apiKeyFile, '');
  if (!token) {
    console.error(`[cashclaw-metal] no API key at ${cfg.apiKeyFile} — run \`cashclaw-metal setup\``);
    process.exitCode = 1;
    return;
  }
  if (!(await probeGatewayHealth(cfg))) {
    console.error(`[cashclaw-metal] gateway :${cfg.gatewayPort} not healthy — run \`cashclaw-metal start\``);
    process.exitCode = 1;
    return;
  }
  console.log(`[cashclaw-metal] bench — ${runs} streaming run(s), max_tokens=${maxTokens}, via :${cfg.gatewayPort}`);
  const results = [];
  for (let i = 0; i < runs; i++) {
    try {
      const r = await benchOnce(cfg, token, maxTokens);
      results.push(r);
      console.log(
        `  run ${i + 1}/${runs}: TTFT ${r.ttftMs ?? '-'}ms | decode ${r.tokPerSec} tok/s | ${r.completionTokens} tok (${r.tokenSource}) | total ${r.totalMs}ms`,
      );
    } catch (err) {
      console.error(`  run ${i + 1}/${runs} FAILED: ${err?.message || err}`);
    }
    if (i < runs - 1) await sleep(1500);
  }
  if (results.length === 0) {
    console.error('[cashclaw-metal] bench: all runs failed');
    process.exitCode = 1;
    return;
  }
  const med = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
  };
  console.log(
    `[cashclaw-metal] bench summary (${results.length}/${runs} ok): TTFT median ${med(results.map((r) => r.ttftMs ?? 0))}ms | decode median ${med(results.map((r) => r.tokPerSec))} tok/s`,
  );
  const out = path.join(cfg.stateDir, 'bench-last.json');
  writeSecureFile(out, `${JSON.stringify({ ts: new Date().toISOString(), runs, maxTokens, results }, null, 2)}\n`);
  console.log(`[cashclaw-metal] bench artifact: ${out}`);
}

async function cmdUi(cfg) {
  const up = await probeAppHealth(cfg);
  if (!up) {
    console.error(`[cashclaw-metal] app on :${cfg.appPort} is not healthy — run \`cashclaw-metal start\` first`);
    process.exitCode = 1;
    return;
  }
  const url = `http://127.0.0.1:${cfg.appPort}`;
  console.log(`[cashclaw-metal] opening ${url}`);
  spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
}

// ---------------------------------------------------------------------------
// solana — standalone Python Solana DevWatch desk wrapper (100% non-custodial)
// ---------------------------------------------------------------------------
export const SOLANA_SUBCOMMANDS = Object.freeze({
  enter: 'enter.py',
  scan: 'scan.py',
  watch: 'watch.py',
  pulse: 'pulse.py',
  report: 'report.py',
  book: 'book.py',
});

export function buildSolanaEnv(baseEnv = process.env, opts = {}) {
  const env = { ...baseEnv };
  // ADR-001 PAPER_ONLY / non-custodial invariant: always force LIVE_TRADING_ENABLED=false
  // and strip any accidental wallet secret env vars before spawning Python.
  for (const key of Object.keys(env)) {
    if (/(?:PRIVATE_KEY|SECRET_KEY|SEED_PHRASE|MNEMONIC|KEYPAIR)/i.test(key)) {
      delete env[key];
    }
  }
  env.LIVE_TRADING_ENABLED = 'false';
  env.PYTHONDONTWRITEBYTECODE = '1';
  if (opts.stateDir && !env.SOLANA_DATA_DIR) {
    env.SOLANA_DATA_DIR = path.join(opts.stateDir, 'solana-desk');
  }
  if (opts.solanaDir) {
    env.PYTHONPATH = env.PYTHONPATH
      ? `${opts.solanaDir}${path.delimiter}${env.PYTHONPATH}`
      : opts.solanaDir;
  }
  env.NO_PROXY = buildNoProxyValue(env.NO_PROXY);
  env.no_proxy = env.NO_PROXY;
  return env;
}

function printSolanaUsage() {
  console.log(`cashclaw-metal solana — Standalone Python Solana DevWatch Desk (100% non-custodial, LIVE_TRADING_ENABLED=false)

Usage: cashclaw-metal solana <subcommand> [args...]

Subcommands:
  enter <mint>                      Screen a single Solana mint (paper mode by default)
  scan                              Discover $0/day DexScreener Solana leads
  watch [--config PATH] [--max-ticks N]
                                    Run continuous watcher (SIGTERM to stop cleanly)
  pulse                             Run social/on-chain pulse check ($0/day local Qwen4 default)
  report                            Print REA scorecard
  book <track-add|track-close> ...  Manual HITL paper/tracking book helpers
  test [pytest-args...]             Run Solana desk unit tests (python3 -m pytest tests)
  --help                            Show this help message`);
}

function cmdSolana(cfg, args = []) {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printSolanaUsage();
    return;
  }

  const solanaDir = path.join(SCRIPT_DIR, 'solana-desk-py');
  if (!fs.existsSync(solanaDir)) {
    console.error(`[cashclaw-metal] solana-desk-py not found at ${solanaDir}`);
    process.exitCode = 1;
    return;
  }

  const pythonBin = whichSync('python3', [cfg.binDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  if (!pythonBin) {
    console.error('[cashclaw-metal] python3 not found on PATH — install Python 3 to run `cashclaw-metal solana`');
    process.exitCode = 1;
    return;
  }

  const env = buildSolanaEnv(process.env, { stateDir: cfg.stateDir, solanaDir });
  let pyArgs;
  let spawnCwd = process.cwd();
  if (sub === 'test') {
    pyArgs = ['-m', 'pytest', '-p', 'no:cacheprovider', path.join(solanaDir, 'tests'), ...args.slice(1)];
    spawnCwd = solanaDir;
  } else {
    const scriptName = Object.hasOwn(SOLANA_SUBCOMMANDS, sub) ? SOLANA_SUBCOMMANDS[sub] : undefined;
    if (!scriptName) {
      console.error(`[cashclaw-metal] unknown solana subcommand: ${sub}`);
      printSolanaUsage();
      process.exitCode = 1;
      return;
    }
    const scriptPath = path.join(solanaDir, scriptName);
    if (!fs.existsSync(scriptPath)) {
      console.error(`[cashclaw-metal] solana script not found: ${scriptPath}`);
      process.exitCode = 1;
      return;
    }
    pyArgs = [scriptPath, ...args.slice(1)];
  }

  const res = spawnSync(pythonBin, pyArgs, {
    stdio: 'inherit',
    cwd: spawnCwd,
    env,
  });
  if (res.error) {
    console.error(`[cashclaw-metal] failed to run python3: ${res.error.message}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = res.status ?? 1;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------
function printUsage() {
  console.log(`cashclaw-metal — CashClaw Metal Kit CLI (issue #88)

Usage: cashclaw-metal <command> [options]

Commands:
  doctor [--json]     Hardware, binaries, model, D1 state, ports, attach detection
  setup               Provision state dirs, Spotlight guards, API key, install kit, launchd agent
  start [--backend-only] [--restart]
                      --backend-only: ensure :8090 backend is up (boot if down),
                      skip gateway/app/ticker (gateway wake path)
  stop                Stop launchd agent + ticker/app/gateway; :8090 only if CashClaw booted it
  restart             stop + start
  status [--json] [--emit-telemetry]
                      Live gateway/backend/app/ticker/D1/launchd health (optionally emit QuantKit fleet telemetry)
  hud [--watch]       Bloomberg Terminal Cockpit (or one-shot snapshot + state/hud-status.txt)
  seed-bots [--profile=A|B]
                      Idempotently seed isolated state/binh-phap.sqlite paper bots (Profile A or B, 100% Paper Mode)
  backtest-oos [--symbols=BTCUSDT,ETHUSDT,SOLUSDT] [--json]
                      Walk-Forward Out-of-Sample Backtest (2022–2026) with VIP-0 fees & slippage
  backtest-v3 [--json]
                      12-Coin Breadth + Honest Maker Limit-Chase + Vol-Targeting + Binance/OKX Perp-Perp Arb
  d1 migrate|preflight|status
  gate                npm run quality:gate
  bench [--runs=N] [--max-tokens=N]
                      TTFT + decode tok/s benchmark through gateway :8091
  supervise           (launchd) keep backend/gateway/app/ticker alive; do not run by hand
  solana <enter|scan|watch|pulse|report|book|test|--help>
                      Run standalone Python Solana DevWatch desk (100% non-custodial, LIVE_TRADING_ENABLED=false)
  ui                  Open the local app on :8787`);
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const optVal = (name) => {
    const hit = rest.find((a) => a.startsWith(`--${name}=`));
    return hit ? Number(hit.split('=')[1]) : undefined;
  };
  const strOpt = (name, fb) => {
    const hit = rest.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : fb;
  };
  const opts = {
    json: rest.includes('--json'),
    emitTelemetry: rest.includes('--emit-telemetry'),
    backendOnly: rest.includes('--backend-only'),
    withApp: rest.includes('--with-app'),
    watch: rest.includes('--watch'),
    restart: rest.includes('--restart'),
    profile: strOpt('profile', 'A'),
    runs: optVal('runs'),
    maxTokens: optVal('max-tokens'),
  };
  const cfg = resolveConfig();

  switch (cmd) {
    case 'seed-bots': {
      const res = seedPaperBots(cfg.binhPhapDb, opts.profile);
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'backtest-oos': {
      const res = spawnSync(
        process.execPath,
        ['--no-warnings', path.join(SCRIPT_DIR, 'backtest-oos.mjs'), ...rest],
        { cwd: cfg.repoRoot, stdio: 'inherit' },
      );
      process.exitCode = res.status ?? 1;
      break;
    }
    case 'backtest-v3': {
      const res = spawnSync(
        process.execPath,
        ['--no-warnings', path.join(SCRIPT_DIR, 'backtest-v3-breadth.mjs'), ...rest],
        { cwd: cfg.repoRoot, stdio: 'inherit' },
      );
      process.exitCode = res.status ?? 1;
      break;
    }
    case 'doctor':
      await cmdDoctor(cfg, opts);
      break;
    case 'setup':
      cmdSetup(cfg);
      break;
    case 'start':
      if (opts.restart) await cmdStop(cfg);
      await cmdStart(cfg, opts);
      break;
    case 'stop':
      await cmdStop(cfg);
      break;
    case 'restart':
      await cmdStop(cfg);
      await cmdStart(cfg, opts);
      break;
    case 'status':
      await cmdStatus(cfg, opts);
      break;
    case 'hud':
      await cmdHud(cfg, opts);
      break;
    case 'd1':
      cmdD1(cfg, rest.find((a) => !a.startsWith('--')));
      break;
    case 'gate':
      cmdGate(cfg);
      break;
    case 'bench':
      await cmdBench(cfg, opts);
      break;
    case 'supervise':
      await cmdSupervise(cfg);
      break;
    case 'solana':
      cmdSolana(cfg, rest);
      break;
    case 'ui':
      await cmdUi(cfg);
      break;
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      printUsage();
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printUsage();
      process.exitCode = 1;
  }
}

function isMainEntry(argv1, selfFile) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfFile);
  } catch {
    return path.resolve(argv1) === path.resolve(selfFile);
  }
}

if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`[cashclaw-metal] ${err?.message || err}`);
    process.exitCode = 1;
  });
}