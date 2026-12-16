/**
 * Typed event-sourced RunEvent contracts for deterministic replay and cross-runtime telemetry.
 * Shared across TS backtest, Worker paper-forward, and CashClaw Metal daemon JSONL logs.
 */

import { z } from 'zod';

export const RUN_EVENT_SCHEMA_VERSION = 1;

export const RunSourceRuntimeSchema = z.enum([
  'ts_backtest',
  'ts_paper',
  'metal_daemon',
  'solana_desk',
]);
export type RunSourceRuntime = z.infer<typeof RunSourceRuntimeSchema>;

export const RunEventTypeSchema = z.enum([
  'RUN_STARTED',
  'ORDER_SUBMITTED',
  'ORDER_FILLED',
  'ORDER_CANCELLED',
  'ORDER_REJECTED',
  'EMULATOR_TRIGGERED',
  'RISK_BLOCKED',
  'RUN_COMPLETED',
]);
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

export const RunEventSchema = z.object({
  schemaVersion: z.number().int().min(1),
  runId: z.string().min(1),
  seq: z.number().int().min(1),
  botId: z.string().min(1),
  sourceRuntime: RunSourceRuntimeSchema,
  eventType: RunEventTypeSchema,
  tsMs: z.number().int().min(0),
  causationId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  prevHash: z.string().nullable(),
  eventHash: z.string().min(1),
});

export type RunEvent = z.infer<typeof RunEventSchema>;

export interface AppendRunEventInput {
  readonly eventType: RunEventType;
  readonly tsMs: number;
  readonly causationId?: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RunSummaryRecord {
  readonly runId: string;
  readonly botId: string;
  readonly sourceRuntime: RunSourceRuntime;
  readonly eventCount: number;
  readonly startedAtMs: number;
  readonly lastEventAtMs: number;
  readonly lastEventType: string;
  readonly tailHash: string;
}

export interface ReplayVerificationResult {
  readonly ok: boolean;
  readonly runId: string | null;
  readonly eventCount: number;
  readonly chainValid: boolean;
  readonly stateHash: string;
  readonly expectedStateHash: string | null;
  readonly ledgerEquityMicroUsd: string;
  readonly openOrderCount: number;
  readonly errors: readonly string[];
}
