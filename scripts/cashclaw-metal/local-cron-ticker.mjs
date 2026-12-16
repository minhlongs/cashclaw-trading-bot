#!/usr/bin/env node
/**
 * local-cron-ticker.mjs — 24/7 local cron loop driver (issue #88, CashClaw Metal Kit).
 *
 * Why this exists: the built `.open-next/worker.js` exports `fetch` only — there is no
 * `scheduled` handler, so the local preview server on :8787 cannot receive cron events
 * (and the production CF Cron Trigger config is dead for the same reason — filed as a
 * separate ai-handle issue). This ticker drives the REAL `scheduled()` code path
 * in-process via vite-node + `cron-tick.ts`, against the local Miniflare D1 SQLite file.
 *
 * Spawned detached by `cashclaw-metal start`; kept alive across reboots by the launchd
 * plist in Phase 3 (com.cashclaw.metal.plist). Zero npm dependencies.
 *
 * Usage: node local-cron-ticker.mjs --repo-root <dir> [--interval-sec 300] [--state-dir <dir>]
 *
 * Writes a heartbeat to <state-dir>/ticker-heartbeat.json after every tick:
 *   { pid, startedAtMs, lastTickMs, lastStatus: 'ok'|'fail'|'paused', consecutiveFailures, ticks }
 * Honors <state-dir>/pause.flag (skip ticks while present, like the gateway pause file).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const TICK_TIMEOUT_MS = 240_000; // kill a stuck vite-node tick after 4 minutes

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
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

function writeHeartbeat(stateDir, hb) {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = path.join(stateDir, 'ticker-heartbeat.json');
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(hb, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(`[ticker] heartbeat write failed: ${err?.message || err}`);
  }
}

function runTick({ repoRoot, sqlitePath }) {
  return new Promise((resolve) => {
    const viteNode = path.join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs');
    const cronTick = path.join(repoRoot, 'scripts', 'cashclaw-metal', 'cron-tick.ts');
    if (!fs.existsSync(viteNode) || !fs.existsSync(cronTick)) {
      resolve({ status: 'fail', detail: `missing ${!fs.existsSync(viteNode) ? 'vite-node' : 'cron-tick.ts'}` });
      return;
    }
    const child = spawn(
      process.execPath,
      ['--no-warnings', viteNode, '-c', 'vitest.config.ts', cronTick, '--repo-root', repoRoot],
      {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CASHCLAW_REPO_ROOT: repoRoot,
          ...(sqlitePath ? { CASHCLAW_D1_SQLITE: sqlitePath } : {}),
        },
      },
    );
    let tail = '';
    const collect = (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const killTimer = setTimeout(() => {
      console.error(`[ticker] tick exceeded ${TICK_TIMEOUT_MS / 1000}s — killing pid ${child.pid}`);
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 5000);
    }, TICK_TIMEOUT_MS);

    child.on('error', (err) => {
      clearTimeout(killTimer);
      resolve({ status: 'fail', detail: `spawn error: ${err?.message || err}` });
    });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      const lastLine = tail.trim().split('\n').filter(Boolean).pop() || '';
      resolve({ status: code === 0 ? 'ok' : 'fail', detail: lastLine.slice(0, 300) });
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(args['repo-root'] || process.cwd());
  const stateDir = path.resolve(args['state-dir'] || path.join(repoRoot, '.cashclaw-metal-state'));
  const intervalMs = Math.max(30, Number(args['interval-sec']) || 300) * 1000;
  const pauseFile = path.join(stateDir, 'pause.flag');
  const globalKillFile = path.resolve(
    process.env.QUANTKIT_KILL_ALL_FLAG || path.join(os.homedir(), '.local', 'share', 'quantkit', 'KILL_ALL.flag'),
  );

  const hb = {
    pid: process.pid,
    startedAtMs: Date.now(),
    lastTickMs: null,
    lastStatus: 'starting',
    consecutiveFailures: 0,
    ticks: 0,
  };
  writeHeartbeat(stateDir, hb);
  console.log(`[ticker] started pid=${process.pid} repo=${repoRoot} interval=${intervalMs / 1000}s`);

  let stopping = false;
  const stop = () => {
    stopping = true;
    console.log('[ticker] stopping');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  while (!stopping) {
    if (fs.existsSync(pauseFile) || fs.existsSync(globalKillFile)) {
      hb.lastStatus = 'paused';
      writeHeartbeat(stateDir, hb);
    } else {
      const sqlitePath = findD1Sqlite(repoRoot);
      const result = await runTick({ repoRoot, sqlitePath });
      hb.ticks += 1;
      hb.lastTickMs = Date.now();
      hb.lastStatus = result.status;
      hb.consecutiveFailures = result.status === 'ok' ? 0 : hb.consecutiveFailures + 1;
      writeHeartbeat(stateDir, hb);
      console.log(`[ticker] tick #${hb.ticks} ${result.status} ${result.detail ? `— ${result.detail}` : ''}`);
    }

    // Sleep in 1s slices so SIGTERM stops the loop promptly.
    const deadline = Date.now() + intervalMs;
    while (!stopping && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(`[ticker] fatal: ${err?.message || err}`);
  process.exitCode = 1;
});