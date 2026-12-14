#!/usr/bin/env node
/**
 * local-app-runner.mjs — canonical local CashClaw app server (issue #88).
 *
 * Boots `opennextjs-cloudflare preview` (wrangler dev passthrough) on 127.0.0.1:8787
 * against the built `.open-next/worker.js`, with the local Miniflare D1 binding at
 * `.wrangler/state/v3/d1/` — so `next dev`'s null-D1 problem never applies and the
 * app talks to local SQLite, never the remote `cashclaw-db`.
 *
 * HARD RULES (ADR-001 + paper-only hook contract):
 *   - NEVER passes -r/--remote (refuses to run against production Cloudflare resources).
 *   - Binds strictly to 127.0.0.1.
 *
 * Spawned detached by `cashclaw-metal start`; stdout/stderr flow into state/app.log.
 * Zero npm dependencies.
 *
 * Usage: node local-app-runner.mjs [--port 8787] [--repo-root <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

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

function findRepoRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'wrangler.jsonc')) && fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return startDir;
    dir = parent;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(args['repo-root'] || findRepoRoot(process.cwd()));
  const stateDir = args['state-dir'] ? path.resolve(args['state-dir']) : '';
  const port = Number(args['port']) || 8787;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error(`[app-runner] invalid port: ${args['port']}`);
    process.exit(1);
  }

  const workerJs = path.join(repoRoot, '.open-next', 'worker.js');
  if (!fs.existsSync(workerJs)) {
    console.error(
      `[app-runner] .open-next/worker.js missing in ${repoRoot} — run \`npm run build:worker\` first.`,
    );
    process.exit(1);
  }

  const bin = path.join(repoRoot, 'node_modules', '.bin', 'opennextjs-cloudflare');
  if (!fs.existsSync(bin)) {
    console.error(`[app-runner] opennextjs-cloudflare binary not found at ${bin} — run \`npm install\` first.`);
    process.exit(1);
  }

  // Loopback-only, local-only. --remote is categorically refused (see header).
  const childArgs = ['preview', '--port', String(port), '--ip', '127.0.0.1'];
  console.log(`[app-runner] starting: ${bin} ${childArgs.join(' ')} (cwd=${repoRoot})`);
  const child = spawn(bin, childArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    // Own process group: `wrangler dev` spawns workerd as a grandchild that does NOT
    // die when the wrapper gets SIGTERM. Killing the group takes the whole tree down.
    detached: true,
    env: { ...process.env, NODE_ENV: 'preview' },
  });

  const pgidFile = stateDir ? path.join(stateDir, 'app-pgid.pid') : '';
  if (pgidFile && child.pid) {
    try {
      fs.writeFileSync(pgidFile, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // non-fatal
    }
  }

  let killTimer = null;
  const forward = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    }
    if (signal === 'SIGTERM' && !killTimer) {
      killTimer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }, 3000);
      killTimer.unref?.();
    }
  };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));

  child.on('exit', (code, signal) => {
    if (killTimer) clearTimeout(killTimer);
    if (pgidFile) {
      try {
        fs.unlinkSync(pgidFile);
      } catch {
        // ignore
      }
    }
    console.log(`[app-runner] preview exited code=${code} signal=${signal ?? '-'}`);
    process.exit(code == null ? 1 : code);
  });
  child.on('error', (err) => {
    console.error(`[app-runner] spawn failed: ${err?.message || err}`);
    process.exit(1);
  });
}

main();