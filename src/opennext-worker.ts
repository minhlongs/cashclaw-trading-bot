// Custom Cloudflare Workers entry point for @opennextjs/cloudflare.
// Composes the OpenNext-generated Next.js fetch handler with CashClaw's
// scheduled cron handler (src/worker-cron.ts) so triggers.crons in
// wrangler.jsonc executes queue draining and optional micro-ingest.

// @ts-ignore -- Generated at build time by `@opennextjs/cloudflare build`
import openNextWorker from '../.open-next/worker.js';
import { scheduled } from './worker-cron';
import type { WorkerEnv } from './worker-env';
import type { ScheduledEvent } from './worker-types';

interface OpenNextFetchHandler {
  fetch: (
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ) => Response | Promise<Response>;
}

const nextHandler = openNextWorker as OpenNextFetchHandler;

export { scheduled };

const worker = {
  fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Response | Promise<Response> {
    return nextHandler.fetch(request, env, ctx);
  },
  scheduled(
    event: ScheduledEvent,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    return scheduled(event, env, ctx);
  },
};

export default worker;
