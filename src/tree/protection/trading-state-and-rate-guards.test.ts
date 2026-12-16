import { describe, expect, it } from 'vitest';
import { CapitalProtectionEngine, makeStressContext, makeStressOrder } from './index';
import {
  evaluateTradingStateGate,
  StrategyCommandRateLimiter,
  type TradingState,
} from './trading-state-and-rate-guards';

describe('evaluateTradingStateGate', () => {
  it.each<[TradingState, boolean, boolean, string]>([
    ['ACTIVE', false, true, 'TRADING_STATE_ACTIVE'],
    ['ACTIVE', true, true, 'TRADING_STATE_ACTIVE'],
    ['REDUCING', true, true, 'TRADING_STATE_REDUCING_ALLOWED'],
    ['REDUCING', false, false, 'TRADING_STATE_REDUCING_ONLY'],
    ['HALTED', true, false, 'TRADING_STATE_HALTED'],
    ['HALTED', false, false, 'TRADING_STATE_HALTED'],
  ])('state=%s reduceOnly=%s -> allowed=%s (%s)', (state, reduceOnly, allowed, reason) => {
    expect(evaluateTradingStateGate(state, reduceOnly)).toEqual({ allowed, reason });
  });
});

describe('StrategyCommandRateLimiter', () => {
  it('allows burst up to maxTokens then rejects with exact retryAfterMs', () => {
    const limiter = new StrategyCommandRateLimiter({ maxTokens: 3, refillPerSec: 2 });

    expect(limiter.consume('strat-a', 'SUBMIT', 1_000)).toEqual({
      allowed: true,
      remainingTokens: 2,
      retryAfterMs: 0,
      reason: 'RATE_LIMIT_ALLOWED',
    });
    expect(limiter.consume('strat-a', 'SUBMIT', 1_000)).toEqual({
      allowed: true,
      remainingTokens: 1,
      retryAfterMs: 0,
      reason: 'RATE_LIMIT_ALLOWED',
    });
    expect(limiter.consume('strat-a', 'SUBMIT', 1_000)).toEqual({
      allowed: true,
      remainingTokens: 0,
      retryAfterMs: 0,
      reason: 'RATE_LIMIT_ALLOWED',
    });

    // Depleted: 1 token deficit at 2 tokens/sec -> 500ms retryAfterMs
    expect(limiter.consume('strat-a', 'SUBMIT', 1_000)).toEqual({
      allowed: false,
      remainingTokens: 0,
      retryAfterMs: 500,
      reason: 'RATE_LIMIT_EXCEEDED',
    });
  });

  it('refills tokens deterministically from explicit nowMs and caps at maxTokens', () => {
    const limiter = new StrategyCommandRateLimiter({ maxTokens: 2, refillPerSec: 2 });

    expect(limiter.consume('strat-a', 'SUBMIT', 10_000).allowed).toBe(true);
    expect(limiter.consume('strat-a', 'SUBMIT', 10_000).allowed).toBe(true);

    // 250ms elapsed -> +0.5 tokens, still < 1 token, retryAfterMs = 250ms
    const partial = limiter.consume('strat-a', 'SUBMIT', 10_250);
    expect(partial.allowed).toBe(false);
    expect(partial.remainingTokens).toBeCloseTo(0.5, 6);
    expect(partial.retryAfterMs).toBe(250);

    // Another 250ms elapsed -> reaches 1.0 token, consume succeeds leaving 0
    const unlocked = limiter.consume('strat-a', 'SUBMIT', 10_500);
    expect(unlocked.allowed).toBe(true);
    expect(unlocked.remainingTokens).toBeCloseTo(0, 6);
    expect(unlocked.retryAfterMs).toBe(0);

    // Long idle period caps refill at maxTokens (2 -> consume 1 -> 1 remaining)
    const capped = limiter.consume('strat-a', 'SUBMIT', 60_500);
    expect(capped.allowed).toBe(true);
    expect(capped.remainingTokens).toBe(1);
  });

  it('isolates buckets per strategyId and per SUBMIT vs MODIFY kind', () => {
    const limiter = new StrategyCommandRateLimiter({
      SUBMIT: { maxTokens: 1, refillPerSec: 1 },
      MODIFY: { maxTokens: 2, refillPerSec: 1 },
    });

    expect(limiter.consume('strat-a', 'SUBMIT', 1_000).allowed).toBe(true);
    expect(limiter.consume('strat-a', 'SUBMIT', 1_000).allowed).toBe(false);

    // strat-b SUBMIT is independent
    expect(limiter.consume('strat-b', 'SUBMIT', 1_000).allowed).toBe(true);

    // strat-a MODIFY has its own independent bucket with maxTokens=2
    expect(limiter.consume('strat-a', 'MODIFY', 1_000).allowed).toBe(true);
    expect(limiter.consume('strat-a', 'MODIFY', 1_000).allowed).toBe(true);
    expect(limiter.consume('strat-a', 'MODIFY', 1_000).allowed).toBe(false);
  });

  it('rejects non-monotonic timestamps fail-closed without mutating bucket state', () => {
    const limiter = new StrategyCommandRateLimiter({ maxTokens: 2, refillPerSec: 1 });
    expect(limiter.consume('strat-a', 'SUBMIT', 5_000).allowed).toBe(true);

    const backwards = limiter.consume('strat-a', 'SUBMIT', 4_999);
    expect(backwards).toEqual({
      allowed: false,
      remainingTokens: 1,
      retryAfterMs: 0,
      reason: 'NON_MONOTONIC_TIMESTAMP',
    });
    expect(limiter.getBucketState('strat-a', 'SUBMIT')).toEqual({
      tokens: 1,
      lastRefillMs: 5_000,
    });
  });

  it('rejects invalid configs, invalid timestamps, and empty strategyId fail-closed', () => {
    const badMax = new StrategyCommandRateLimiter({ maxTokens: 0, refillPerSec: 1 });
    expect(badMax.consume('strat-a', 'SUBMIT', 1_000)).toEqual({
      allowed: false,
      remainingTokens: 0,
      retryAfterMs: 0,
      reason: 'INVALID_RATE_LIMIT_CONFIG',
    });

    const badRefill = new StrategyCommandRateLimiter({ maxTokens: 5, refillPerSec: -1 });
    expect(badRefill.consume('strat-a', 'MODIFY', 1_000).reason).toBe('INVALID_RATE_LIMIT_CONFIG');

    const badNan = new StrategyCommandRateLimiter({ maxTokens: Number.NaN, refillPerSec: 1 });
    expect(badNan.consume('strat-a', 'SUBMIT', 1_000).reason).toBe('INVALID_RATE_LIMIT_CONFIG');

    const valid = new StrategyCommandRateLimiter({ maxTokens: 2, refillPerSec: 1 });
    expect(valid.consume('   ', 'SUBMIT', 1_000).reason).toBe('INVALID_STRATEGY_ID');
    expect(valid.consume('strat-a', 'SUBMIT', -5).reason).toBe('INVALID_TIMESTAMP');
    expect(valid.consume('strat-a', 'SUBMIT', Number.POSITIVE_INFINITY).reason).toBe('INVALID_TIMESTAMP');
  });
});

describe('CapitalProtectionEngine tradingState and rate-limit integration', () => {
  it('enforces kill-switch precedence over depleted rate-limiter and halts evaluateTick on HALTED', () => {
    const engine = new CapitalProtectionEngine();
    const ctx = makeStressContext();
    const ord = makeStressOrder({ reduceOnly: false });
    engine.setCommandRateLimits({ maxTokens: 1, refillPerSec: 0.1 });
    expect(engine.evaluatePreTrade(ord, ctx).allowed).toBe(true);
    expect(engine.evaluatePreTrade(ord, ctx).controlId).toBe(16);

    engine.setGlobalKillSwitch(true, 'HALT_ONLY');
    const ksRes = engine.evaluatePreTrade(ord, ctx);
    expect(ksRes.allowed).toBe(false);
    expect(ksRes.posture).toBe('HALT_ONLY');
    expect(ksRes.action).toBe('GLOBAL_KILL_SWITCH');

    engine.setGlobalKillSwitch(false);
    engine.setTradingState('HALTED');
    const tickRes = engine.evaluateTick(ctx);
    expect(tickRes.allowed).toBe(false);
    expect(tickRes.action).toBe('EMERGENCY_HALT');
  });
});
