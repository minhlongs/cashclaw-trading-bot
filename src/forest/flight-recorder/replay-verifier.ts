/**
 * Pure deterministic event-sourced state replay verifier.
 * Verifies SHA-256 hash chain, reconstructs MicroDoubleEntryLedger + PaperOrderLifecycleEngine,
 * and asserts bit-identical stateHash against RUN_COMPLETED.payload.expectedStateHash.
 */

import { PaperOrderLifecycleEngine } from '@/tree/execution/lifecycle/paper-order-lifecycle-engine';
import { MicroDoubleEntryLedger, ZERO_BIGINT } from '@/tree/ledger';
import { canonicalJson, sha256HexSync } from '@/tree/protection/tail-stress-math';
import { computeRunEventHash } from './run-event-log';
import type { ReplayVerificationResult, RunEvent } from './run-event-types';

export function computeExecutionStateHash(
  ledger: MicroDoubleEntryLedger,
  lifecycle: PaperOrderLifecycleEngine,
): string {
  const balances = ledger.getAccountBalances();
  const positions = [...ledger.getAllPositions()]
    .sort((a, b) => a.symbol.localeCompare(b.symbol))
    .map((p) => ({
      symbol: p.symbol,
      signedQtyBase: p.signedQtyBase.toString(),
      openNotionalMicroUsd: p.openNotionalMicroUsd.toString(),
      openMarginMicroUsd: p.openMarginMicroUsd.toString(),
    }));
  const orders = [...lifecycle.getAllOrders()]
    .sort((a, b) => a.clientOrderId.localeCompare(b.clientOrderId))
    .map((o) => ({
      clientOrderId: o.clientOrderId,
      symbol: o.symbol,
      side: o.side,
      state: o.state,
      filledQtyBase: o.filledQtyBase.toString(),
      remainingQtyBase: o.remainingQtyBase.toString(),
      reservedMicroUsd: o.reservedMicroUsd.toString(),
    }));
  return sha256HexSync(
    canonicalJson({
      botId: ledger.getBotId(),
      version: ledger.getVersion(),
      balances: {
        CASH_AVAILABLE: balances.CASH_AVAILABLE.toString(),
        MARGIN_RESERVED: balances.MARGIN_RESERVED.toString(),
        POSITION_MARGIN: balances.POSITION_MARGIN.toString(),
        INITIAL_CAPITAL: balances.INITIAL_CAPITAL.toString(),
        REALIZED_PNL: balances.REALIZED_PNL.toString(),
        FEES_EXPENSE: balances.FEES_EXPENSE.toString(),
        FUNDING_NET: balances.FUNDING_NET.toString(),
      },
      positions,
      orders,
    }),
  );
}

function parseBigIntField(payload: Readonly<Record<string, unknown>>, key: string): bigint | null {
  const raw = payload[key];
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return BigInt(raw);
  if (typeof raw === 'number' && Number.isInteger(raw)) return BigInt(raw);
  return null;
}

function replayOrderSubmitted(ev: RunEvent, lifecycle: PaperOrderLifecycleEngine, errors: string[]): void {
  const p = ev.payload;
  const qty = parseBigIntField(p, 'quantityBase');
  const price = parseBigIntField(p, 'priceMicroUsd');
  const validSide = p.side === 'buy' || p.side === 'sell';
  const validType = p.type === 'market' || p.type === 'limit';
  if (!qty || !price || !validSide || !validType || typeof p.clientOrderId !== 'string' || typeof p.symbol !== 'string') {
    errors.push(`seq ${ev.seq}: INVALID_ORDER_SUBMITTED_PAYLOAD`);
    return;
  }
  const res = lifecycle.submitOrder({
    idempotencyKey: p.clientOrderId,
    symbol: p.symbol,
    side: p.side as 'buy' | 'sell',
    type: p.type as 'market' | 'limit',
    quantityBase: qty,
    priceMicroUsd: price,
    reduceOnly: Boolean(p.reduceOnly),
    nowMs: ev.tsMs,
  });
  if (!res.ok) errors.push(`seq ${ev.seq}: ${res.error}`);
}

function replayOrderFilled(ev: RunEvent, lifecycle: PaperOrderLifecycleEngine, errors: string[]): void {
  const p = ev.payload;
  const qty = parseBigIntField(p, 'fillQtyBase');
  const price = parseBigIntField(p, 'fillPriceMicroUsd');
  const fee = parseBigIntField(p, 'feeMicroUsd') ?? ZERO_BIGINT;
  if (!qty || !price || typeof p.fillEventId !== 'string' || typeof p.clientOrderId !== 'string') {
    errors.push(`seq ${ev.seq}: INVALID_ORDER_FILLED_PAYLOAD`);
    return;
  }
  const res = lifecycle.applyFillEvent({
    fillEventId: p.fillEventId,
    clientOrderId: p.clientOrderId,
    seq: ev.seq,
    fillQtyBase: qty,
    fillPriceMicroUsd: price,
    feeMicroUsd: fee,
    timestampMs: ev.tsMs,
  });
  if (!res.ok) errors.push(`seq ${ev.seq}: ${res.error}`);
}

function replaySingleEvent(
  ev: RunEvent,
  ledger: MicroDoubleEntryLedger,
  lifecycle: PaperOrderLifecycleEngine,
  errors: string[],
): string | null {
  if (ev.eventType === 'RUN_STARTED') {
    const cap = parseBigIntField(ev.payload, 'initialCapitalMicroUsd');
    if (cap !== null && cap > ZERO_BIGINT) {
      const res = ledger.depositCapital(`replay_init_${ev.runId}`, cap, ev.tsMs);
      if (!res.ok) errors.push(`seq ${ev.seq}: ${res.error}`);
    }
    return null;
  }
  if (ev.eventType === 'ORDER_SUBMITTED') { replayOrderSubmitted(ev, lifecycle, errors); return null; }
  if (ev.eventType === 'ORDER_FILLED') { replayOrderFilled(ev, lifecycle, errors); return null; }
  if (ev.eventType === 'ORDER_CANCELLED' || ev.eventType === 'ORDER_REJECTED') {
    if (typeof ev.payload.clientOrderId !== 'string') {
      errors.push(`seq ${ev.seq}: INVALID_ORDER_STATUS_PAYLOAD`);
      return null;
    }
    const status = ev.eventType === 'ORDER_CANCELLED' ? 'cancelled' : 'rejected';
    const res = lifecycle.applyOrderStatusEvent({
      clientOrderId: ev.payload.clientOrderId, status, seq: ev.seq, timestampMs: ev.tsMs,
    });
    if (!res.ok) errors.push(`seq ${ev.seq}: ${res.error}`);
    return null;
  }
  if (ev.eventType === 'RUN_COMPLETED' && typeof ev.payload.expectedStateHash === 'string') {
    return ev.payload.expectedStateHash;
  }
  return null;
}

function verifyEventChainLink(
  ev: RunEvent, index: number, runId: string, botId: string, expectedPrev: string | null, lastTs: number, errors: string[],
): boolean {
  let valid = true;
  if (ev.runId !== runId) { valid = false; errors.push(`seq ${ev.seq}: RUN_ID_MISMATCH`); }
  if (ev.botId !== botId) { valid = false; errors.push(`seq ${ev.seq}: BOT_ID_MISMATCH`); }
  if (ev.seq !== index + 1) { valid = false; errors.push(`seq ${ev.seq}: NON_CONTIGUOUS_SEQ (expected ${index + 1})`); }
  if (index > 0 && ev.tsMs < lastTs) { valid = false; errors.push(`seq ${ev.seq}: NON_MONOTONIC_TS`); }
  if (ev.prevHash !== expectedPrev) { valid = false; errors.push(`seq ${ev.seq}: PREV_HASH_MISMATCH`); }
  const { eventHash, ...base } = ev;
  if (computeRunEventHash(base) !== eventHash) { valid = false; errors.push(`seq ${ev.seq}: EVENT_HASH_TAMPERED`); }
  return valid;
}

export function replayAndVerify(
  events: readonly RunEvent[],
  expectedStateHashOverride?: string,
): ReplayVerificationResult {
  if (events.length === 0) {
    return {
      ok: false, runId: null, eventCount: 0, chainValid: false, stateHash: '',
      expectedStateHash: expectedStateHashOverride ?? null, ledgerEquityMicroUsd: '0',
      openOrderCount: 0, errors: ['EMPTY_EVENT_STREAM'],
    };
  }
  const errors: string[] = [];
  const { runId, botId } = events[0];
  const ledger = new MicroDoubleEntryLedger(botId);
  const lifecycle = new PaperOrderLifecycleEngine({ botId, ledger });
  let expectedPrev: string | null = null;
  let lastTs = 0;
  let chainValid = true;
  let recordedExpectedHash: string | null = null;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!verifyEventChainLink(ev, i, runId, botId, expectedPrev, lastTs, errors)) chainValid = false;
    expectedPrev = ev.eventHash;
    lastTs = ev.tsMs;
    const maybeHash = replaySingleEvent(ev, ledger, lifecycle, errors);
    if (maybeHash) recordedExpectedHash = maybeHash;
  }

  const stateHash = computeExecutionStateHash(ledger, lifecycle);
  const targetHash = expectedStateHashOverride ?? recordedExpectedHash;
  if (targetHash !== null && targetHash !== stateHash) {
    errors.push(`STATE_HASH_MISMATCH: expected=${targetHash} actual=${stateHash}`);
  }
  const openOrderCount = lifecycle.getAllOrders().filter((o) => o.state === 'open' || o.state === 'partially_filled').length;
  return {
    ok: chainValid && errors.length === 0,
    runId, eventCount: events.length, chainValid, stateHash, expectedStateHash: targetHash,
    ledgerEquityMicroUsd: ledger.getBalanceSheet().equityMicroUsd.toString(), openOrderCount, errors,
  };
}
