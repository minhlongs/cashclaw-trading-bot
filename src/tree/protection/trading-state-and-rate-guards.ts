/**
 * Pure deterministic trading-state gate and per-strategy token-bucket command rate limiter.
 * Zero I/O, zero ambient Date.now(), fail-closed on invalid configs or non-monotonic timestamps.
 */

import { buildProtectionDecision } from './protection-decision-helpers';
import type { PreTradeOrderCandidate, ProtectionDecision } from './protection-types';

export type TradingState = 'ACTIVE' | 'REDUCING' | 'HALTED';

export type CommandRateKind = 'SUBMIT' | 'MODIFY';

export interface RateLimitConfig {
  readonly maxTokens: number;
  readonly refillPerSec: number;
}

export interface CommandRateLimitMap {
  readonly SUBMIT: RateLimitConfig;
  readonly MODIFY: RateLimitConfig;
}

export interface TradingStateGateResult {
  readonly allowed: boolean;
  readonly reason: string;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remainingTokens: number;
  readonly retryAfterMs: number;
  readonly reason: string;
}

export interface TokenBucketSnapshot {
  readonly tokens: number;
  readonly lastRefillMs: number;
}

interface MutableBucket {
  tokens: number;
  lastRefillMs: number;
}

function isValidRateLimitConfig(config: RateLimitConfig | undefined): config is RateLimitConfig {
  if (!config) return false;
  return (
    Number.isFinite(config.maxTokens) &&
    config.maxTokens >= 1 &&
    Number.isFinite(config.refillPerSec) &&
    config.refillPerSec > 0
  );
}

function isValidTimestamp(nowMs: number): boolean {
  return Number.isFinite(nowMs) && nowMs >= 0;
}

function isSingleRateLimitConfig(
  config: RateLimitConfig | CommandRateLimitMap,
): config is RateLimitConfig {
  return 'maxTokens' in config && 'refillPerSec' in config;
}

export function evaluateTradingStateGate(
  state: TradingState,
  reduceOnly: boolean,
): TradingStateGateResult {
  switch (state) {
    case 'ACTIVE':
      return { allowed: true, reason: 'TRADING_STATE_ACTIVE' };
    case 'REDUCING':
      return reduceOnly
        ? { allowed: true, reason: 'TRADING_STATE_REDUCING_ALLOWED' }
        : { allowed: false, reason: 'TRADING_STATE_REDUCING_ONLY' };
    case 'HALTED':
      return { allowed: false, reason: 'TRADING_STATE_HALTED' };
    default:
      return { allowed: false, reason: 'TRADING_STATE_INVALID' };
  }
}

export class StrategyCommandRateLimiter {
  private readonly configs: Readonly<Record<CommandRateKind, RateLimitConfig>>;
  private readonly buckets = new Map<string, MutableBucket>();

  constructor(config: RateLimitConfig | CommandRateLimitMap) {
    this.configs = isSingleRateLimitConfig(config)
      ? { SUBMIT: config, MODIFY: config }
      : { SUBMIT: config.SUBMIT, MODIFY: config.MODIFY };
  }

  consume(strategyId: string, kind: CommandRateKind, nowMs: number): RateLimitDecision {
    const cfg = this.configs[kind];
    if (!isValidRateLimitConfig(cfg)) {
      return {
        allowed: false,
        remainingTokens: 0,
        retryAfterMs: 0,
        reason: 'INVALID_RATE_LIMIT_CONFIG',
      };
    }

    if (!strategyId.trim()) {
      return {
        allowed: false,
        remainingTokens: 0,
        retryAfterMs: 0,
        reason: 'INVALID_STRATEGY_ID',
      };
    }

    if (!isValidTimestamp(nowMs)) {
      return {
        allowed: false,
        remainingTokens: 0,
        retryAfterMs: 0,
        reason: 'INVALID_TIMESTAMP',
      };
    }

    const key = `${strategyId}::${kind}`;
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: cfg.maxTokens, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      if (nowMs < bucket.lastRefillMs) {
        return {
          allowed: false,
          remainingTokens: bucket.tokens,
          retryAfterMs: 0,
          reason: 'NON_MONOTONIC_TIMESTAMP',
        };
      }
      const elapsedSec = (nowMs - bucket.lastRefillMs) / 1000;
      bucket.tokens = Math.min(cfg.maxTokens, bucket.tokens + elapsedSec * cfg.refillPerSec);
      bucket.lastRefillMs = nowMs;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        remainingTokens: bucket.tokens,
        retryAfterMs: 0,
        reason: 'RATE_LIMIT_ALLOWED',
      };
    }

    const deficit = 1 - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / cfg.refillPerSec) * 1000);
    return {
      allowed: false,
      remainingTokens: bucket.tokens,
      retryAfterMs,
      reason: 'RATE_LIMIT_EXCEEDED',
    };
  }

  getBucketState(strategyId: string, kind: CommandRateKind): TokenBucketSnapshot | undefined {
    const bucket = this.buckets.get(`${strategyId}::${kind}`);
    return bucket ? { tokens: bucket.tokens, lastRefillMs: bucket.lastRefillMs } : undefined;
  }

  reset(strategyId?: string): void {
    if (strategyId === undefined) {
      this.buckets.clear();
      return;
    }
    this.buckets.delete(`${strategyId}::SUBMIT`);
    this.buckets.delete(`${strategyId}::MODIFY`);
  }
}

export function evaluatePreTradeTradingStateAndRate(
  state: TradingState,
  rateLimiter: StrategyCommandRateLimiter | null,
  order: PreTradeOrderCandidate,
  nowMs: number,
): ProtectionDecision | null {
  const gate = evaluateTradingStateGate(state, order.reduceOnly);
  if (!gate.allowed) {
    return buildProtectionDecision({
      allowed: false,
      action: state === 'HALTED' ? 'EMERGENCY_HALT' : 'REJECT_PRETRADE',
      posture: state === 'HALTED' ? 'HALT_ONLY' : 'REDUCE_ONLY_TWAP',
      controlId: 15,
      reason: gate.reason,
    });
  }
  if (!rateLimiter) return null;
  const rate = rateLimiter.consume(order.strategyId, 'SUBMIT', nowMs);
  if (rate.allowed) return null;
  return buildProtectionDecision({
    allowed: false, action: 'REJECT_PRETRADE', posture: 'PASS', controlId: 16,
    reason: `${rate.reason} (retryAfterMs=${rate.retryAfterMs})`,
  });
}
