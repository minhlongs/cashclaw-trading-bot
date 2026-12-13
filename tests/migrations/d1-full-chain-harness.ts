// D1-faithful full-chain SQLite harness (0001..0019) for migration rehearsal & E2E tests.
// Enforces Cloudflare D1 (workerd) transaction & foreign-key semantics:
//   - PRAGMA foreign_keys = ON at connection creation;
//   - Each migration executes inside an implicit BEGIN IMMEDIATE ... COMMIT transaction
//     (matching D1, where PRAGMA foreign_keys=OFF is a no-op inside an active transaction
//     and PRAGMA legacy_alter_table=ON is blocked/no-op).

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { D1Database, D1PreparedStatement } from '@/lib/db/types';
import type { D1DatabaseLike, D1PreparedStatementLike } from '@/tree/ledger';
import type { LeaseD1DatabaseLike } from '@/ee/scheduler/d1-lease-store';

export type SqlBindPrimitive = number | string | bigint | null;

export interface SqlitePreparedStmtLike {
  get(...params: SqlBindPrimitive[]): unknown;
  all(...params: SqlBindPrimitive[]): unknown[];
  run(...params: SqlBindPrimitive[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

export interface SqliteDatabaseSyncLike {
  readonly isTransaction: boolean;
  exec(sql: string): void;
  prepare(sql: string): SqlitePreparedStmtLike;
  close(): void;
}

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: new (location: string) => SqliteDatabaseSyncLike;
};

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export interface HarnessFaultInjection {
  failMidBatchAtIndex?: number;
  failMidBatchMessage?: string;
}

interface BoundSqlOperation {
  readonly sql: string;
  readonly params: readonly SqlBindPrimitive[];
}

export type UnifiedTestD1Database = D1Database & D1DatabaseLike & LeaseD1DatabaseLike;

export interface FullChainD1Harness {
  readonly sqlite: SqliteDatabaseSyncLike;
  readonly db: UnifiedTestD1Database;
  readonly fault: HarnessFaultInjection;
  applyMigrationsRange(fromNum: number, toNum: number): string[];
  applyRawMigrationLikeD1(sql: string): void;
  integrityCheck(): string;
  foreignKeyCheck(): unknown[];
  sha256Query(sql: string): string;
}

function listMigrationFilesInRange(fromNum: number, toNum: number): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .filter((f) => {
      const n = Number(f.slice(0, 4));
      return n >= fromNum && n <= toNum;
    });
}

function sanitizeD1RestrictedPragmas(sql: string): string {
  // In Cloudflare workerd D1, PRAGMA legacy_alter_table is unauthorized/no-op;
  // strip any attempt to rely on legacy_alter_table so tests match workerd strictly.
  return sql.replace(/PRAGMA\s+legacy_alter_table\s*=\s*(ON|1)\s*;/gi, '');
}

function normalizeParam(val: unknown): SqlBindPrimitive {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'string' || typeof val === 'bigint') {
    return val;
  }
  return JSON.stringify(val);
}

function createBoundStatement(
  sqlite: SqliteDatabaseSyncLike,
  sql: string,
  rawParams: readonly unknown[] = [],
): D1PreparedStatement & D1PreparedStatementLike & { __op: BoundSqlOperation } {
  const params = rawParams.map(normalizeParam);
  return {
    __op: { sql, params },
    bind(...values: unknown[]) {
      return createBoundStatement(sqlite, sql, values);
    },
    async first<T = unknown>(): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...params) as T | undefined;
      return row ? ({ ...(row as object) } as T) : null;
    },
    async firstRow<T = unknown>(): Promise<T | null> {
      const row = sqlite.prepare(sql).get(...params) as T | undefined;
      return row ? ({ ...(row as object) } as T) : null;
    },
    async all<T = unknown>(): Promise<{ results: T[]; meta: { duration: number } }> {
      const rows = sqlite.prepare(sql).all(...params) as T[];
      return {
        results: rows.map((r) => ({ ...(r as object) } as T)),
        meta: { duration: 0 },
      };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return {
        meta: {
          changes: Number(info.changes),
          last_row_id: Number(info.lastInsertRowid),
          duration: 0,
        },
      };
    },
  };
}

function executeBatchAtomically<T>(
  sqlite: SqliteDatabaseSyncLike,
  fault: HarnessFaultInjection,
  statements: readonly D1PreparedStatement[],
): T[] {
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const results: unknown[] = [];
    for (let i = 0; i < statements.length; i++) {
      if (fault.failMidBatchAtIndex === i) {
        fault.failMidBatchAtIndex = undefined;
        throw new Error(fault.failMidBatchMessage ?? 'INJECTED_MID_BATCH_FAILURE');
      }
      const op = (statements[i] as unknown as { __op: BoundSqlOperation }).__op;
      const trimmed = op.sql.trimStart().toUpperCase();
      if (trimmed.startsWith('SELECT')) {
        const rows = sqlite.prepare(op.sql).all(...op.params);
        results.push({ results: rows, meta: { changes: 0, last_row_id: 0, duration: 0 } });
      } else {
        const info = sqlite.prepare(op.sql).run(...op.params);
        results.push({
          results: [],
          meta: {
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            duration: 0,
          },
        });
      }
    }
    sqlite.exec('COMMIT');
    return results as T[];
  } catch (error) {
    if (sqlite.isTransaction) {
      sqlite.exec('ROLLBACK');
    }
    throw error;
  }
}

export function createFullChainD1Harness(initialMaxMigration?: number): FullChainD1Harness {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const fault: HarnessFaultInjection = {};

  const applyRawMigrationLikeD1 = (rawSql: string): void => {
    const cleaned = sanitizeD1RestrictedPragmas(rawSql);
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      sqlite.exec(cleaned);
      sqlite.exec('COMMIT');
    } catch (error) {
      if (sqlite.isTransaction) {
        sqlite.exec('ROLLBACK');
      }
      throw error;
    }
  };

  const applyMigrationsRange = (fromNum: number, toNum: number): string[] => {
    const files = listMigrationFilesInRange(fromNum, toNum);
    for (const file of files) {
      const fullPath = path.join(MIGRATIONS_DIR, file);
      applyRawMigrationLikeD1(fs.readFileSync(fullPath, 'utf8'));
    }
    return files;
  };

  if (initialMaxMigration !== undefined) {
    applyMigrationsRange(1, initialMaxMigration);
  }

  const db = {
    prepare(query: string) {
      return createBoundStatement(sqlite, query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<T[]> {
      return executeBatchAtomically<T>(sqlite, fault, statements);
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return '';
    },
  } as unknown as UnifiedTestD1Database;

  return {
    sqlite,
    db,
    fault,
    applyMigrationsRange,
    applyRawMigrationLikeD1,
    integrityCheck(): string {
      const row = sqlite.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      return row.integrity_check;
    },
    foreignKeyCheck(): unknown[] {
      return sqlite.prepare('PRAGMA foreign_key_check;').all();
    },
    sha256Query(sql: string): string {
      const rows = sqlite.prepare(sql).all();
      return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    },
  };
}
