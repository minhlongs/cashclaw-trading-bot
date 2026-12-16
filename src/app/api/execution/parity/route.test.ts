import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunEventLog } from '@/forest/flight-recorder';
import { GET } from './route';

const mockCreateServerClient = vi.fn();

vi.mock('@/lib/db/client', () => ({
  createServerClient: () => mockCreateServerClient(),
}));

describe('GET /api/execution/parity', () => {
  beforeEach(() => {
    mockCreateServerClient.mockReset();
  });

  it('rejects invalid limit parameter with 400', async () => {
    const res = await GET(new Request('http://localhost/api/execution/parity?limit=999'));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  it('returns paper_only empty fallback when D1 is not connected', async () => {
    mockCreateServerClient.mockReturnValue(null);
    const res = await GET(new Request('http://localhost/api/execution/parity'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { mode: string; d1Connected: boolean; runs: unknown[]; selectedReplay: unknown };
    };
    expect(body.ok).toBe(true);
    expect(body.data.mode).toBe('paper_only');
    expect(body.data.d1Connected).toBe(false);
    expect(body.data.runs).toEqual([]);
  });

  it('loads recent runs and verifies selected runId replay from D1', async () => {
    const log = new InMemoryRunEventLog('run-api-1', 'bot-api', 'ts_backtest');
    log.append({ eventType: 'RUN_STARTED', tsMs: 1_000, payload: { initialCapitalMicroUsd: '1000000000' } });
    log.append({ eventType: 'RUN_COMPLETED', tsMs: 2_000, payload: {} });
    const events = log.getEvents();

    const fakeDb = {
      prepare: vi.fn((sql: string) => ({
        bind: () => ({
          all: async () => {
            if (sql.includes('GROUP BY')) {
              return {
                results: [{
                  run_id: 'run-api-1',
                  bot_id: 'bot-api',
                  source_runtime: 'ts_backtest',
                  event_count: 2,
                  started_at_ms: 1_000,
                  last_event_at_ms: 2_000,
                  last_event_type: 'RUN_COMPLETED',
                  tail_hash: events[1].eventHash,
                }],
              };
            }
            return {
              results: events.map((e) => ({
                run_id: e.runId,
                seq: e.seq,
                schema_version: e.schemaVersion,
                bot_id: e.botId,
                source_runtime: e.sourceRuntime,
                event_type: e.eventType,
                ts_ms: e.tsMs,
                causation_id: e.causationId,
                payload_json: JSON.stringify(e.payload),
                prev_hash: e.prevHash,
                event_hash: e.eventHash,
              })),
            };
          },
        }),
      })),
    };
    mockCreateServerClient.mockReturnValue(fakeDb);

    const unauthRes = await GET(new Request('http://localhost/api/execution/parity?limit=5'));
    expect(unauthRes.status).toBe(401);

    const res = await GET(new Request('http://localhost/api/execution/parity?limit=5&runId=run-api-1', {
      headers: { 'x-user-id': 'user-1' },
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { runs: { runId: string }[]; selectedReplay: { ok: boolean; chainValid: boolean } };
    };
    expect(body.ok).toBe(true);
    expect(body.data.runs).toHaveLength(1);
    expect(body.data.runs[0].runId).toBe('run-api-1');
    expect(body.data.selectedReplay.ok).toBe(true);
    expect(body.data.selectedReplay.chainValid).toBe(true);
  });
});
