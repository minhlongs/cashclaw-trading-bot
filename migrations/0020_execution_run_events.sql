-- Deterministic Execution Run Events Table (Nautilus-inspired event-sourced replay log).
-- Append-only, seq-ordered, SHA-256 hash-chained run events shared across TS backtest,
-- Worker paper-forward, and CashClaw Metal daemon telemetry.
-- Re-runnable: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS only.

CREATE TABLE IF NOT EXISTS execution_run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  bot_id TEXT NOT NULL,
  source_runtime TEXT NOT NULL CHECK (source_runtime IN ('ts_backtest', 'ts_paper', 'metal_daemon', 'solana_desk')),
  event_type TEXT NOT NULL,
  ts_ms INTEGER NOT NULL CHECK (ts_ms >= 0),
  causation_id TEXT,
  payload_json TEXT NOT NULL,
  prev_hash TEXT,
  event_hash TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_execution_run_events_bot_ts
  ON execution_run_events (bot_id, ts_ms DESC);

CREATE INDEX IF NOT EXISTS idx_execution_run_events_run_type
  ON execution_run_events (run_id, event_type);
