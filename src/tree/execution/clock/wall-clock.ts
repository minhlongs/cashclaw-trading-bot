/**
 * Injectable WallClock for live/paper runtimes.
 * Supports deterministic time injection in tests while defaulting to Date.now().
 * Timer callbacks are polled explicitly via flushDueTimers() to stay 100% pure
 * and Cloudflare Workers isolate-safe without dangling setTimeout handles.
 */

import type { Clock, ClockTimerCallback } from './clock-types';

interface PendingWallTimer {
  readonly id: string;
  readonly triggerAtMs: number;
  readonly sequence: number;
  readonly callback: ClockTimerCallback;
}

export class WallClock implements Clock {
  private readonly nowProvider: () => number;
  private nextSeq = 1;
  private readonly timers = new Map<string, PendingWallTimer>();

  public constructor(nowProvider: () => number = () => Date.now()) {
    this.nowProvider = nowProvider;
  }

  public nowMs(): number {
    return Math.trunc(this.nowProvider());
  }

  public scheduleAt(triggerAtMs: number, callback: ClockTimerCallback): string {
    if (!Number.isFinite(triggerAtMs)) {
      throw new Error(`INVALID_TIMER_TIMESTAMP_MS: ${triggerAtMs}`);
    }
    const sequence = this.nextSeq++;
    const id = `wall_timer_${sequence}`;
    this.timers.set(id, {
      id,
      triggerAtMs: Math.trunc(triggerAtMs),
      sequence,
      callback,
    });
    return id;
  }

  public cancelTimer(timerId: string): boolean {
    return this.timers.delete(timerId);
  }

  public pendingTimerCount(): number {
    return this.timers.size;
  }

  /** Flush any timers due at or before the current wall-clock timestamp. */
  public flushDueTimers(): number {
    const now = this.nowMs();
    const due = Array.from(this.timers.values())
      .filter((t) => t.triggerAtMs <= now)
      .sort((a, b) => (a.triggerAtMs - b.triggerAtMs) || (a.sequence - b.sequence));

    let firedCount = 0;
    for (const timer of due) {
      if (!this.timers.delete(timer.id)) continue;
      timer.callback(now);
      firedCount += 1;
    }
    return firedCount;
  }
}
