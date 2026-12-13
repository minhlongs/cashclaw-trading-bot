// One-shot local cron tick driver — CashClaw Metal Kit (issue #88).
//
// Runs the REAL `scheduled()` handler from src/worker-cron.ts against the local
// Miniflare D1 SQLite file via node:sqlite — zero src/ changes, zero remote calls,
// zero Cloudflare account usage. Invoked by local-cron-ticker.mjs through vite-node
// (same pattern as the g13:checkpoint package.json script).
//
// Why not POST /__scheduled on :8787: the built .open-next/worker.js exports fetch
// only (no `scheduled` handler), so the opennext preview server cannot receive cron
// events. Driving scheduled() in-process is the only way to exercise the production
// cron code path locally. See docs/governance/cashclaw-metal-kit-plan.md.
//
// PAPER/BACKTEST ONLY (ADR-001): this script never places orders; it drains the
// in-memory exchange request queues exactly like the Cloudflare cron trigger does.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { scheduled } from '@/worker-cron';
import { getBotManager } from '@/tree/bot';
import type { WorkerEnv } from '@/worker-env';
import type { ScheduledEvent } from '@/worker-types';
import type { LeaseD1DatabaseLike, LeaseD1PreparedStatementLike } from '@/ee/scheduler/d1-lease-store';
import type { D1DatabaseLike, D1PreparedStatementLike, D1RunMetaLike } from '@/tree/ledger';

// ---------------------------------------------------------------------------
// node:sqlite via createRequire + local structural types.
// (@types/node in this repo is v20 and lacks node:sqlite typings; the test
// suite uses the same require+cast pattern, e.g. bot-lifecycle-recovery.test.ts.)
// ---------------------------------------------------------------------------
type SqliteRow = Record<string, string | number | bigint | null>;
interface SqliteStatement {
  get(...params: unknown[]): SqliteRow | undefined;
  all(...params: unknown[]): SqliteRow[];
  run(...params: unknown[]): { changes: number | bigint; lastRowId: number | bigint };
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

const requireNode = createRequire(import.meta.url);
const { DatabaseSync } = requireNode('node:sqlite') as {
  DatabaseSync: new (p: string) => SqliteDatabase;
};

// ---------------------------------------------------------------------------
// D1 shim over node:sqlite — satisfies LeaseD1DatabaseLike (lease store) and
// D1DatabaseLike (BotManager deps). WAL + busy_timeout make it safe to share
// the Miniflare D1 file with `opennextjs-cloudflare preview` on :8787.
// ---------------------------------------------------------------------------
type ShimStatement = LeaseD1PreparedStatementLike & D1PreparedStatementLike;

class NodeSqliteD1Shim implements LeaseD1DatabaseLike, D1DatabaseLike {
  readonly #db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.#db = db;
  }

  prepare(query: string): ShimStatement {
    const stmt = this.#db.prepare(query);
    const make = (values: unknown[]): ShimStatement => ({
      bind: (...next: unknown[]): ShimStatement => make(next),
      first: async <T>(): Promise<T | null> => {
        const row = stmt.get(...values);
        return row === undefined ? null : (row as T);
      },
      all: async <T>(): Promise<{ results: T[] }> => ({
        results: stmt.all(...values) as unknown as T[],
      }),
      run: async (): Promise<{ meta: D1RunMetaLike }> => {
        const r = stmt.run(...values);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastRowId) } };
      },
    });
    return make([]);
  }

  async batch<T>(statements: D1PreparedStatementLike[]): Promise<T[]> {
    const out: T[] = [];
    for (const stmt of statements) {
      // D1 batch executes statements sequentially; lease/queue code paths here
      // only ever issue single statements, so sequential execution is faithful.
      const result = await stmt.run();
      out.push(result as unknown as T);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Args / paths
// ---------------------------------------------------------------------------
function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

function findRepoRoot(startDir: string): string {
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

function findD1Sqlite(repoRoot: string, explicit: string): string {
  if (explicit) return explicit;
  const dir = path.join(repoRoot, '.wrangler', 'state', 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (files.length === 0) {
    throw new Error(`No local D1 sqlite under ${dir} — run \`cashclaw-metal d1 migrate\` first.`);
  }
  return files[0];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = args['repo-root'] || findRepoRoot(process.cwd());
  const sqlitePath = findD1Sqlite(repoRoot, args['d1-sqlite'] || process.env.CASHCLAW_D1_SQLITE || '');

  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`Local D1 sqlite not found: ${sqlitePath} — run \`cashclaw-metal d1 migrate\` first.`);
  }

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');

    // Fail closed with actionable guidance when migrations have not been applied.
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_bot_leases'")
      .get();
    if (!tableRow) {
      throw new Error(
        `Local D1 is missing scheduler_bot_leases — run \`cashclaw-metal d1 migrate\` (applies migrations 0001-0019 locally) first.`,
      );
    }

    const shim = new NodeSqliteD1Shim(db);

    // Pre-seed the BotManager singleton with the local shim so scheduled() ->
    // getBotManager() resolves D1 without a Workers runtime context.
    getBotManager({ getD1Database: () => shim });

    const isolateId =
      process.env.CASHCLAW_ISOLATE_ID || `local-ticker-${os.hostname().replace(/\W+/g, '-')}`;
    const env: WorkerEnv = {
      DB: shim,
      CLOUD_LEASE_ENABLED: 'true',
      ISOLATE_ID: isolateId,
      // WorkerEnv requires ASSETS; the cron path never touches static assets.
      ASSETS: {
        fetch: async () =>
          new Response('not found', { status: 404, headers: { 'x-cashclaw-local': 'cron-tick' } }),
      },
    };
    const event: ScheduledEvent = {
      scheduledTime: Date.now(),
      cron: '*/5 * * * *',
    };
    // scheduled() types _ctx as Cloudflare's ExecutionContext; the cron path only
    // uses waitUntil (if at all), so a minimal cast is faithful and dependency-free.
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        void Promise.resolve(p).catch((err: unknown) => {
          console.error('[cron-tick] waitUntil task failed:', err);
        });
      },
      passThroughOnException: () => {},
      exports: {} as Record<string, unknown>,
      props: {} as Record<string, unknown>,
      tracing: undefined,
      abort: new AbortController().signal,
    } as unknown as Parameters<typeof scheduled>[2];

    const startedMs = Date.now();
    await scheduled(event, env, ctx);
    // Lease observability: scheduled() acquires a D1 CAS lease and releases it
    // fenced in `finally`. Log the post-tick state so acquire+release is visible
    // per tick (a released lease has expires_at_ms <= now; fencing_token counts
    // acquires). Inspect failures never mask the tick result.
    let leaseState = 'no-lease-row';
    try {
      const rows = db
        .prepare(
          'SELECT bot_id, holder_id, fencing_token, expires_at_ms FROM scheduler_bot_leases',
        )
        .all() as Array<{ bot_id: string; holder_id: string; fencing_token: number; expires_at_ms: number }>;
      const nowMs = Date.now();
      leaseState =
        rows
          .map(
            (r) =>
              `${r.bot_id}:fence=${r.fencing_token}:holder=${r.holder_id}:${r.expires_at_ms <= nowMs ? 'released' : 'HELD'}`,
          )
          .join(' ') || 'no-lease-row';
    } catch {
      leaseState = 'lease-inspect-failed';
    }
    console.log(
      `[cron-tick] ok isolate=${isolateId} sqlite=${path.basename(sqlitePath)} lease[${leaseState}] elapsedMs=${Date.now() - startedMs}`,
    );
  } finally {
    db.close();
  }

  // One-shot driver: exit explicitly. Imported modules (BotManager orchestrator,
  // logger, vite-node server) can leave handles that would otherwise keep this
  // process alive past the tick; the ticker relies on process exit to advance.
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(`[cron-tick] fail: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
  process.exit(1);
});