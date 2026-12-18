/**
 * Clean-room Nautilus-inspired parity bridge & SHA-256 hash-chained JSONL RunEvent sink
 * for CashClaw Metal Node ESM daemon (ADR-001 paper-only).
 * Schema matches `RunEventSchema` (schemaVersion=1) in `src/forest/flight-recorder/run-event-types.ts`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RUN_EVENT_SCHEMA_VERSION = 1;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeMetalRunEventHash(event) {
  return sha256Hex(canonicalJson({
    schemaVersion: event.schemaVersion,
    runId: event.runId,
    seq: event.seq,
    botId: event.botId,
    sourceRuntime: event.sourceRuntime,
    eventType: event.eventType,
    tsMs: event.tsMs,
    causationId: event.causationId,
    payload: event.payload,
    prevHash: event.prevHash,
  }));
}

export function mapWarPostureToTradingState(posture) {
  const normalized = String(posture ?? '').trim().toUpperCase();
  if (
    normalized === 'TONG_CONG' ||
    normalized === 'CHINH_CHIEN' ||
    normalized === 'TIEN_BINH' ||
    normalized === 'TAN_CONG' ||
    normalized === 'ACTIVE'
  ) {
    return 'ACTIVE';
  }
  if (normalized === 'PHONG_NGU' || normalized === 'THU_BINH' || normalized === 'REDUCING') {
    return 'REDUCING';
  }
  if (normalized === 'AN_BINH' || normalized === 'HALTED') {
    return 'HALTED';
  }
  return 'HALTED';
}

export function evaluateMetalTradingStateGate(tradingState, reduceOnly) {
  if (tradingState === 'ACTIVE') return { allowed: true, reason: 'TRADING_STATE_ACTIVE' };
  if (reduceOnly) {
    return {
      allowed: true,
      reason: tradingState === 'REDUCING' ? 'TRADING_STATE_REDUCING_ALLOWED' : 'TRADING_STATE_HALTED_REDUCE_ONLY_ALLOWED',
    };
  }
  if (tradingState === 'REDUCING') {
    return { allowed: false, reason: 'TRADING_STATE_REDUCING_ONLY' };
  }
  return { allowed: false, reason: 'TRADING_STATE_HALTED' };
}

export function evaluateMetalStopTrigger(position, price) {
  if (!position || !Number.isFinite(price) || price <= 0) return { triggered: false, reason: null };
  const stop = Number(position.stopPrice);
  if (!Number.isFinite(stop) || stop <= 0) return { triggered: false, reason: null };
  const side = String(position.side ?? '').toUpperCase();
  if (side === 'LONG' && price <= stop) return { triggered: true, reason: 'STOP_TRIGGERED_LONG' };
  if (side === 'SHORT' && price >= stop) return { triggered: true, reason: 'STOP_TRIGGERED_SHORT' };
  return { triggered: false, reason: null };
}

export function createMetalRunEventSink({ runId, botId, filePath }) {
  if (!runId || !String(runId).trim()) throw new Error('INVALID_RUN_ID');
  if (!botId || !String(botId).trim()) throw new Error('INVALID_BOT_ID');
  let seq = 0;
  let prevHash = null;
  let lastTsMs = 0;

  return {
    append({ eventType, tsMs, causationId = null, payload = {} }) {
      const normalizedTs = Math.trunc(Number(tsMs));
      if (!Number.isFinite(normalizedTs) || normalizedTs < 0) {
        throw new Error(`INVALID_EVENT_TS_MS: ${tsMs}`);
      }
      if (seq > 0 && normalizedTs < lastTsMs) {
        throw new Error(`NON_MONOTONIC_EVENT_TS: ${normalizedTs} < ${lastTsMs}`);
      }
      const nextSeq = seq + 1;
      const base = {
        schemaVersion: RUN_EVENT_SCHEMA_VERSION,
        runId: String(runId),
        seq: nextSeq,
        botId: String(botId),
        sourceRuntime: 'metal_daemon',
        eventType: String(eventType),
        tsMs: normalizedTs,
        causationId: causationId === null ? null : String(causationId),
        payload: { ...payload },
        prevHash,
      };
      const eventHash = computeMetalRunEventHash(base);
      const full = { ...base, eventHash };
      if (filePath) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.appendFileSync(filePath, `${JSON.stringify(full)}\n`, 'utf8');
      }
      seq = nextSeq;
      prevHash = eventHash;
      lastTsMs = normalizedTs;
      return full;
    },
    getTailHash() {
      return prevHash;
    },
    getSeq() {
      return seq;
    },
  };
}
