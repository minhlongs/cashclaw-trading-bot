// Unit tests for custom OpenNext Cloudflare Worker entry point (src/opennext-worker.ts)
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkerEnv } from './worker-env';
import type { ScheduledEvent } from './worker-types';

const mocks = vi.hoisted(() => ({
  openNextFetch: vi.fn(),
  cronScheduled: vi.fn(),
}));

vi.mock('../.open-next/worker.js', () => ({
  default: {
    fetch: mocks.openNextFetch,
  },
}));

vi.mock('./worker-cron', () => ({
  scheduled: mocks.cronScheduled,
}));

import worker, { scheduled } from './opennext-worker';

function makeEnv(): WorkerEnv {
  return {
    DB: null,
    ADMIN_TOKEN: 'test-token',
    VERSION: 'v1.0.0',
    ASSETS: { fetch: vi.fn().mockResolvedValue(new Response('ok')) },
  };
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
  } as unknown as ExecutionContext;
}

describe('opennext-worker custom entry point', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports default.fetch, default.scheduled, and named scheduled', () => {
    expect(typeof worker.fetch).toBe('function');
    expect(typeof worker.scheduled).toBe('function');
    expect(typeof scheduled).toBe('function');
    expect(scheduled).toBe(mocks.cronScheduled);
  });

  it('delegates default.fetch to the OpenNext generated worker fetch handler', async () => {
    const expected = new Response('next-ok', { status: 200 });
    mocks.openNextFetch.mockResolvedValueOnce(expected);

    const request = new Request('https://cashclaw.example/dashboard');
    const env = makeEnv();
    const ctx = makeCtx();

    const response = await worker.fetch(request, env, ctx);
    expect(response).toBe(expected);
    expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);
    expect(mocks.openNextFetch).toHaveBeenCalledWith(request, env, ctx);
  });

  it('delegates default.scheduled to worker-cron scheduled handler', async () => {
    mocks.cronScheduled.mockResolvedValueOnce(undefined);

    const event: ScheduledEvent = {
      scheduledTime: 1700000000000,
      cron: '*/5 * * * *',
    };
    const env = makeEnv();
    const ctx = makeCtx();

    await worker.scheduled(event, env, ctx);
    expect(mocks.cronScheduled).toHaveBeenCalledTimes(1);
    expect(mocks.cronScheduled).toHaveBeenCalledWith(event, env, ctx);
  });
});
