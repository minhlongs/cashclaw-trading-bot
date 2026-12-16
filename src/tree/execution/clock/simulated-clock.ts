/**
 * Deterministic monotonic SimulatedClock for backtests and event-sourced replay.
 * Fires scheduled timers strictly in (triggerAtMs ASC, sequence ASC) order.
 */

import type { Clock, ClockTimerCallback, ScheduledTimer } from './clock-types';

interface InternalTimer extends ScheduledTimer {
  readonly callback: ClockTimerCallback;
  cancelled: boolean;
}

export class SimulatedClock implements Clock {
  private currentMs: number;
  private nextSeq = 1;
  private readonly timers = new Map<string, InternalTimer>();

  public constructor(initialTimeMs = 0) {
    if (!Number.isFinite(initialTimeMs) || initialTimeMs < 0) {
      throw new Error(`INVALID_INITIAL_TIME_MS: ${initialTimeMs}`);
    }
    this.currentMs = Math.trunc(initialTimeMs);
  }

  public nowMs(): number {
    return this.currentMs;
  }

  public scheduleAt(triggerAtMs: number, callback: ClockTimerCallback): string {
    if (!Number.isFinite(triggerAtMs)) {
      throw new Error(`INVALID_TIMER_TIMESTAMP_MS: ${triggerAtMs}`);
    }
    const normalizedMs = Math.trunc(triggerAtMs);
    if (normalizedMs < this.currentMs) {
      throw new Error(`TIMER_IN_PAST: trigger=${normalizedMs} < now=${this.currentMs}`);
    }
    const sequence = this.nextSeq++;
    const id = `sim_timer_${sequence}`;
    this.timers.set(id, {
      id,
      triggerAtMs: normalizedMs,
      sequence,
      cancelled: false,
      callback,
    });
    return id;
  }

  public cancelTimer(timerId: string): boolean {
    const entry = this.timers.get(timerId);
    if (!entry || entry.cancelled) return false;
    entry.cancelled = true;
    this.timers.delete(timerId);
    return true;
  }

  public pendingTimerCount(): number {
    return this.timers.size;
  }

  /**
   * Advance clock monotonically to targetTimeMs and fire all due timers
   * in deterministic (triggerAtMs ASC, sequence ASC) order.
   * Returns the number of timers fired.
   */
  public setTimeMs(targetTimeMs: number): number {
    if (!Number.isFinite(targetTimeMs)) {
      throw new Error(`INVALID_TARGET_TIME_MS: ${targetTimeMs}`);
    }
    const normalizedTarget = Math.trunc(targetTimeMs);
    if (normalizedTarget < this.currentMs) {
      throw new Error(`CLOCK_NON_MONOTONIC: target=${normalizedTarget} < now=${this.currentMs}`);
    }

    let firedCount = 0;
    while (true) {
      const nextDue = this.findNextDueTimer(normalizedTarget);
      if (!nextDue) break;
      this.timers.delete(nextDue.id);
      if (nextDue.cancelled) continue;
      this.currentMs = nextDue.triggerAtMs;
      nextDue.callback(this.currentMs);
      firedCount += 1;
    }

    if (normalizedTarget > this.currentMs) {
      this.currentMs = normalizedTarget;
    }
    return firedCount;
  }

  public advanceByMs(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new Error(`INVALID_DELTA_MS: ${deltaMs}`);
    }
    return this.setTimeMs(this.currentMs + Math.trunc(deltaMs));
  }

  private findNextDueTimer(upToMs: number): InternalTimer | undefined {
    let best: InternalTimer | undefined;
    for (const timer of this.timers.values()) {
      if (timer.cancelled || timer.triggerAtMs > upToMs) continue;
      if (
        !best
        || timer.triggerAtMs < best.triggerAtMs
        || (timer.triggerAtMs === best.triggerAtMs && timer.sequence < best.sequence)
      ) {
        best = timer;
      }
    }
    return best;
  }
}
