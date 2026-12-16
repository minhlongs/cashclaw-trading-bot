/**
 * Deterministic SHA-256 hash-chained RunEvent log (in-memory + D1 persistence store).
 */

import type { D1Database } from '@/lib/db/types';
import { canonicalJson, sha256HexSync } from '@/tree/protection/tail-stress-math';
import {
  RUN_EVENT_SCHEMA_VERSION,
  RunEventSchema,
  type AppendRunEventInput,
  type RunEvent,
  type RunSourceRuntime,
  type RunSummaryRecord,
} from './run-event-types';

export function computeRunEventHash(
  event: Omit<RunEvent, 'eventHash'>,
): string {
  const canonical = canonicalJson({
    schemaVersion: event.schemaVersion,
    runId: event.runId,
    seq: event.seq,
    botId: event.botId,
    sourceRuntime: event.sourceRuntime,
    eventType: event.eventType,
    tsMs: event.tsMs,
    causationId: event.causationId,
    payload: event.payload,
    prevHash: event.prevHash,
  });
  return sha256HexSync(canonical);
}

export class InMemoryRunEventLog {
  private readonly runId: string;
  private readonly botId: string;
  private readonly sourceRuntime: RunSourceRuntime;
  private readonly events: RunEvent[] = [];
  private lastHash: string | null = null;
  private lastTsMs = 0;

  public constructor(runId: string, botId: string, sourceRuntime: RunSourceRuntime) {
    if (!runId.trim()) throw new Error('INVALID_RUN_ID');
    if (!botId.trim()) throw new Error('INVALID_BOT_ID');
    this.runId = runId;
    this.botId = botId;
    this.sourceRuntime = sourceRuntime;
  }

  public append(input: AppendRunEventInput): RunEvent {
    const tsMs = Math.trunc(input.tsMs);
    if (!Number.isFinite(tsMs) || tsMs < 0) {
      throw new Error(`INVALID_EVENT_TS_MS: ${input.tsMs}`);
    }
    if (this.events.length > 0 && tsMs < this.lastTsMs) {
      throw new Error(`NON_MONOTONIC_EVENT_TS: ${tsMs} < ${this.lastTsMs}`);
    }
    const base: Omit<RunEvent, 'eventHash'> = {
      schemaVersion: RUN_EVENT_SCHEMA_VERSION,
      runId: this.runId,
      seq: this.events.length + 1,
      botId: this.botId,
      sourceRuntime: this.sourceRuntime,
      eventType: input.eventType,
      tsMs,
      causationId: input.causationId ?? null,
      payload: { ...input.payload },
      prevHash: this.lastHash,
    };
    const eventHash = computeRunEventHash(base);
    const full: RunEvent = { ...base, eventHash };
    this.events.push(full);
    this.lastHash = eventHash;
    this.lastTsMs = tsMs;
    return full;
  }

  public getEvents(): readonly RunEvent[] {
    return [...this.events];
  }

  public getTailHash(): string | null {
    return this.lastHash;
  }
}

interface RawRunEventRow {
  readonly run_id: string;
  readonly seq: number;
  readonly schema_version: number;
  readonly bot_id: string;
  readonly source_runtime: string;
  readonly event_type: string;
  readonly ts_ms: number;
  readonly causation_id: string | null;
  readonly payload_json: string;
  readonly prev_hash: string | null;
  readonly event_hash: string;
}

interface RawRunSummaryRow {
  readonly run_id: string;
  readonly bot_id: string;
  readonly source_runtime: string;
  readonly event_count: number;
  readonly started_at_ms: number;
  readonly last_event_at_ms: number;
  readonly last_event_type: string;
  readonly tail_hash: string;
}

const INSERT_RUN_EVENT_SQL = `INSERT INTO execution_run_events
  (run_id, seq, schema_version, bot_id, source_runtime, event_type, ts_ms, causation_id, payload_json, prev_hash, event_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const RUN_SUMMARY_SELECT = `SELECT e.run_id, e.bot_id, e.source_runtime, COUNT(*) AS event_count,
  MIN(e.ts_ms) AS started_at_ms, MAX(e.ts_ms) AS last_event_at_ms,
  (SELECT e2.event_type FROM execution_run_events e2 WHERE e2.run_id = e.run_id ORDER BY e2.seq DESC LIMIT 1) AS last_event_type,
  (SELECT e3.event_hash FROM execution_run_events e3 WHERE e3.run_id = e.run_id ORDER BY e3.seq DESC LIMIT 1) AS tail_hash
  FROM execution_run_events e`;

export class D1RunEventStore {
  private readonly db: D1Database;

  public constructor(db: D1Database) {
    this.db = db;
  }

  public async appendEvents(events: readonly RunEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const stmts = events.map((e) =>
      this.db
        .prepare(INSERT_RUN_EVENT_SQL)
        .bind(
          e.runId, e.seq, e.schemaVersion, e.botId, e.sourceRuntime,
          e.eventType, e.tsMs, e.causationId, JSON.stringify(e.payload),
          e.prevHash, e.eventHash,
        ),
    );
    await this.db.batch(stmts);
    return events.length;
  }

  public async loadRunEvents(runId: string, userId?: string): Promise<readonly RunEvent[]> {
    const res = userId
      ? await this.db
          .prepare('SELECT e.* FROM execution_run_events e INNER JOIN bots b ON b.id = e.bot_id WHERE e.run_id = ? AND b.user_id = ? ORDER BY e.seq ASC')
          .bind(runId, userId)
          .all<RawRunEventRow>()
      : await this.db
          .prepare('SELECT * FROM execution_run_events WHERE run_id = ? ORDER BY seq ASC')
          .bind(runId)
          .all<RawRunEventRow>();
    return (res.results ?? []).map((row) =>
      RunEventSchema.parse({
        schemaVersion: row.schema_version, runId: row.run_id, seq: row.seq, botId: row.bot_id,
        sourceRuntime: row.source_runtime, eventType: row.event_type, tsMs: row.ts_ms,
        causationId: row.causation_id, payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        prevHash: row.prev_hash, eventHash: row.event_hash,
      }),
    );
  }

  public async listRecentRuns(limit = 20, userId?: string): Promise<readonly RunSummaryRecord[]> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 20;
    const stmt = userId
      ? this.db
          .prepare(`${RUN_SUMMARY_SELECT} INNER JOIN bots b ON b.id = e.bot_id WHERE b.user_id = ? GROUP BY e.run_id, e.bot_id, e.source_runtime ORDER BY last_event_at_ms DESC LIMIT ?`)
          .bind(userId, safeLimit)
      : this.db
          .prepare(`${RUN_SUMMARY_SELECT} GROUP BY e.run_id, e.bot_id, e.source_runtime ORDER BY last_event_at_ms DESC LIMIT ?`)
          .bind(safeLimit);
    const res = await stmt.all<RawRunSummaryRow>();
    return (res.results ?? []).map((r) => ({
      runId: r.run_id, botId: r.bot_id, sourceRuntime: r.source_runtime as RunSourceRuntime,
      eventCount: Number(r.event_count), startedAtMs: Number(r.started_at_ms),
      lastEventAtMs: Number(r.last_event_at_ms), lastEventType: r.last_event_type, tailHash: r.tail_hash,
    }));
  }
}
