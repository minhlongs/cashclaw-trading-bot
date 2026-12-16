import { describe, expect, it } from 'vitest';
import { SimulatedClock, WallClock } from './index';

describe('SimulatedClock', () => {
  it('enforces monotonic timestamps and rejects past timers', () => {
    const clock = new SimulatedClock(1_000);
    expect(clock.nowMs()).toBe(1_000);
    expect(() => clock.setTimeMs(999)).toThrow('CLOCK_NON_MONOTONIC');
    expect(() => clock.scheduleAt(999, () => undefined)).toThrow('TIMER_IN_PAST');
  });

  it('fires timers deterministically by (triggerAtMs, sequence) including cascading timers', () => {
    const clock = new SimulatedClock(100);
    const events: string[] = [];

    clock.scheduleAt(200, (ts) => {
      events.push(`first@${ts}`);
      clock.scheduleAt(250, (ts2) => events.push(`cascaded@${ts2}`));
    });
    clock.scheduleAt(200, (ts) => events.push(`second@${ts}`));
    const cancelId = clock.scheduleAt(220, () => events.push('should-not-fire'));
    expect(clock.cancelTimer(cancelId)).toBe(true);
    expect(clock.cancelTimer(cancelId)).toBe(false);

    const fired = clock.setTimeMs(300);
    expect(fired).toBe(3);
    expect(clock.nowMs()).toBe(300);
    expect(clock.pendingTimerCount()).toBe(0);
    expect(events).toEqual(['first@200', 'second@200', 'cascaded@250']);
  });

  it('advances by deltaMs cleanly', () => {
    const clock = new SimulatedClock(500);
    let firedAt = 0;
    clock.scheduleAt(750, (ts) => { firedAt = ts; });
    expect(clock.advanceByMs(250)).toBe(1);
    expect(firedAt).toBe(750);
    expect(clock.nowMs()).toBe(750);
  });
});

describe('WallClock', () => {
  it('uses injected time provider and flushes due timers in order', () => {
    let fakeNow = 10_000;
    const clock = new WallClock(() => fakeNow);
    const fired: string[] = [];

    clock.scheduleAt(10_500, (ts) => fired.push(`b@${ts}`));
    clock.scheduleAt(10_200, (ts) => fired.push(`a@${ts}`));
    expect(clock.flushDueTimers()).toBe(0);

    fakeNow = 10_600;
    expect(clock.flushDueTimers()).toBe(2);
    expect(fired).toEqual(['a@10600', 'b@10600']);
    expect(clock.pendingTimerCount()).toBe(0);
  });
});
