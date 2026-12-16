import { describe, expect, it } from 'vitest';
import { PaperOrderLifecycleEngine } from '@/tree/execution/lifecycle/paper-order-lifecycle-engine';
import { MicroDoubleEntryLedger } from '@/tree/ledger';
import { computeExecutionStateHash, replayAndVerify } from './replay-verifier';
import { InMemoryRunEventLog } from './run-event-log';

describe('InMemoryRunEventLog and replayAndVerify', () => {
  it('reconstructs identical ledger and OMS stateHash from recorded events', () => {
    const botId = 'bot-replay-1';
    const liveLedger = new MicroDoubleEntryLedger(botId);
    const liveLifecycle = new PaperOrderLifecycleEngine({ botId, ledger: liveLedger });
    const log = new InMemoryRunEventLog('run-001', botId, 'ts_backtest');

    const initCap = BigInt(10_000_000_000);
    liveLedger.depositCapital('replay_init_run-001', initCap, 1_000);
    log.append({ eventType: 'RUN_STARTED', tsMs: 1_000, payload: { initialCapitalMicroUsd: initCap.toString() } });

    const submit = liveLifecycle.submitOrder({
      idempotencyKey: 'ord-1', symbol: 'BTC/USDT', side: 'buy', type: 'limit',
      quantityBase: BigInt(1_000_000), priceMicroUsd: BigInt(50_000_000_000), nowMs: 2_000,
    });
    expect(submit.ok).toBe(true);
    log.append({
      eventType: 'ORDER_SUBMITTED', tsMs: 2_000,
      payload: {
        clientOrderId: 'ord-1', symbol: 'BTC/USDT', side: 'buy', type: 'limit',
        quantityBase: '1000000', priceMicroUsd: '50000000000', reduceOnly: false,
      },
    });

    const fill = liveLifecycle.applyFillEvent({
      fillEventId: 'fill-1', clientOrderId: 'ord-1', seq: 3,
      fillQtyBase: BigInt(1_000_000), fillPriceMicroUsd: BigInt(50_000_000_000), feeMicroUsd: BigInt(2_500_000), timestampMs: 3_000,
    });
    expect(fill.ok).toBe(true);
    log.append({
      eventType: 'ORDER_FILLED', tsMs: 3_000, causationId: 'ord-1',
      payload: {
        fillEventId: 'fill-1', clientOrderId: 'ord-1',
        fillQtyBase: '1000000', fillPriceMicroUsd: '50000000000', feeMicroUsd: '2500000',
      },
    });

    const expectedHash = computeExecutionStateHash(liveLedger, liveLifecycle);
    log.append({ eventType: 'RUN_COMPLETED', tsMs: 4_000, payload: { expectedStateHash: expectedHash } });

    const verified = replayAndVerify(log.getEvents());
    expect(verified.ok).toBe(true);
    expect(verified.chainValid).toBe(true);
    expect(verified.stateHash).toBe(expectedHash);
    expect(verified.openOrderCount).toBe(0);
    expect(verified.errors).toEqual([]);
  });

  it('fails closed when an event payload or hash chain is tampered with', () => {
    const log = new InMemoryRunEventLog('run-tamper', 'bot-t', 'ts_paper');
    log.append({ eventType: 'RUN_STARTED', tsMs: 1_000, payload: { initialCapitalMicroUsd: '1000000000' } });
    log.append({ eventType: 'RUN_COMPLETED', tsMs: 2_000, payload: {} });

    const events = [...log.getEvents()];
    events[0] = { ...events[0], payload: { initialCapitalMicroUsd: '9999999999' } };
    const result = replayAndVerify(events);
    expect(result.ok).toBe(false);
    expect(result.chainValid).toBe(false);
    expect(result.errors.some((e) => e.includes('EVENT_HASH_TAMPERED'))).toBe(true);
  });
});
