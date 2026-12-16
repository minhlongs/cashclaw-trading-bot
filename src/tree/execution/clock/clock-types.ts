/**
 * Injectable deterministic Clock contracts for backtest/paper parity.
 * Eliminates ambient Date.now() calls from execution and replay paths.
 */

export type ClockTimerCallback = (timestampMs: number) => void;

export interface ScheduledTimer {
  readonly id: string;
  readonly triggerAtMs: number;
  readonly sequence: number;
  readonly cancelled: boolean;
}

export interface Clock {
  /** Current timestamp in integer epoch milliseconds. */
  nowMs(): number;
  /** Schedule a one-shot callback at or after triggerAtMs. Returns timer id. */
  scheduleAt(triggerAtMs: number, callback: ClockTimerCallback): string;
  /** Cancel a previously scheduled timer. Returns true if it was pending. */
  cancelTimer(timerId: string): boolean;
  /** Number of pending (unfired, uncancelled) timers. */
  pendingTimerCount(): number;
}
