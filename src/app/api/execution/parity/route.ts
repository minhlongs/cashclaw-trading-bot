// GET /api/execution/parity — read-only deterministic execution & replay telemetry (ADR-001 paper-only)

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { D1RunEventStore, replayAndVerify } from '@/forest/flight-recorder';
import { createServerClient } from '@/lib/db/client';
import { createLogger } from '@/lib/logger';

const log = createLogger('api:execution:parity');

const ParityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  runId: z.string().trim().min(1).max(128).optional(),
});

export async function GET(req: Request) {
  const url = new URL(req.url);
  const parsed = ParityQuerySchema.safeParse({
    limit: url.searchParams.get('limit') ?? undefined,
    runId: url.searchParams.get('runId') ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'Invalid query parameters', details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    );
  }

  const db = createServerClient();
  if (!db) {
    return NextResponse.json({
      ok: true,
      data: {
        mode: 'paper_only',
        d1Connected: false,
        runs: [],
        selectedReplay: null,
      },
    });
  }

  const userId = req.headers.get('x-user-id')?.trim();
  if (!userId) {
    return NextResponse.json({ ok: false, error: 'Authentication required' }, { status: 401 });
  }

  try {
    const store = new D1RunEventStore(db);
    const runs = await store.listRecentRuns(parsed.data.limit, userId);
    let selectedReplay = null;
    if (parsed.data.runId) {
      const events = await store.loadRunEvents(parsed.data.runId, userId);
      selectedReplay = replayAndVerify(events);
    }

    return NextResponse.json({
      ok: true,
      data: {
        mode: 'paper_only',
        d1Connected: true,
        runs,
        selectedReplay,
      },
    });
  } catch (err) {
    log.error('Failed to read execution parity telemetry', err instanceof Error ? err : new Error(String(err)));
    return NextResponse.json(
      { ok: false, error: 'Failed to load execution parity telemetry' },
      { status: 500 },
    );
  }
}
