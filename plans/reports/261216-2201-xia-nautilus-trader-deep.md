# `/ak-xia --deep` Architectural Extraction: `nautechsystems/nautilus_trader` -> `trade-bot` (CashClaw)

- **Date:** 2026-12-16 (`Asia/Saigon`)
- **Worktree / Branch:** `/Users/macbook/orca/workspaces/trade-bot/salmon` (`feat/nautilus-core-kernel`)
- **Tracking Issue:** https://github.com/minhlongs/cashclaw-trading-bot/issues/101
- **Mode:** `--port` (clean-room TypeScript/Node architectural adaptation)
- **License Compliance Attestation:** `nautechsystems/nautilus_trader` is licensed under **GNU LGPL-3.0**. Zero source files, functions, or line-by-line translations from `nautilus_trader` are copied into `trade-bot`. Every module in this extraction is a 100% clean-room TypeScript/Node implementation derived solely from high-level event-driven trading architecture invariants and domain math.

---

## 1. Source Manifest

| Field | Value |
|---|---|
| Source Repository | `https://github.com/nautechsystems/nautilus_trader` |
| Default Branch | `develop` |
| Pinned Commit SHA | `a552931a0fddbc6077289a9db2c1dfcf33de2323` (`2026-12-16T14:20:56Z`) |
| Primary Language | Rust (core) + Python/Cython bindings |
| Source License | GNU Lesser General Public License v3.0 (`LGPL-3.0`) |
| Target Repository | `minhlongs/cashclaw-trading-bot` (`trade-bot`) |
| Target Runtime | TypeScript (Cloudflare Workers + D1 in `src/tree/`, `src/forest/`), Node ESM (`scripts/cashclaw-metal/`) |
| Safety Invariant | **ADR-001 Paper/Backtest Only** — fail-closed, zero live exchange dispatch |

---

## 2. Dependency Matrix (`nautilus_trader` -> CashClaw)

| Nautilus Architectural Pillar | CashClaw Local Surface | Status | Adaptation Strategy |
|---|---|---|---|
| `Clock` (`TestClock` / `LiveClock`) | Ambient `Date.now()` in `engine.ts`, `bot-order-lifecycle-bridge.ts`, `audit-ledger.ts` | `NEW` | Add pure `Clock` port (`SimulatedClock` / `WallClock`) in `src/tree/execution/clock/` |
| `OrderMatchingEngine` + `SimulatedExchange` (OHLC path, resting book, `FillModel`, `LatencyModel`, `FeeModel`) | `src/forest/backtest/paper-exchange.ts` (instant close fill, `hasOpenPosition() => false`), standalone `slippage-model.ts` & `cost-model.ts` | `NEW` (reuse `slippage-model.ts`) | Implement 3-phase `SimulatedMatchingEngine` in `src/tree/execution/simulator/`, delegating L2 walks to `calculateOrderBookExecution` |
| `OrderEmulator` (`STOP_MARKET`, `STOP_LIMIT`, `TRAILING_STOP`, `OCO`/`OTO`) | Ad-hoc intrabar SL inside `scripts/cashclaw-metal/paper-bot-daemon.mjs` | `NEW` | Implement pure `OrderEmulator` in `src/tree/execution/emulator/` and bridge stop/risk contract into `paper-bot-daemon.mjs` |
| `Order` FSM + Idempotency + Reduce-Only | `src/tree/execution/lifecycle/paper-order-lifecycle-engine.ts` | `EXISTS` | Reuse verbatim; wire directly into `SimulatedBacktestEngine` |
| `Portfolio` / `Account` Double-Entry Accounting | `src/tree/ledger/micro-double-entry-ledger.ts` + `d1-atomic-ledger-batcher.ts` | `EXISTS` | Reuse verbatim (BigInt micro-USD + fencing tokens exceed Nautilus float/decimal needs for CashClaw) |
| `RiskEngine` (Pre-Trade Controls + Rate Limits + `TradingState`) | `src/tree/protection/capital-protection-engine.ts` (14 controls + Ed25519 overrides + TWAP unwind) | `EXISTS` (extend) | Keep all 14 controls; add per-strategy submit/modify token-bucket rate limiter and `ACTIVE` / `REDUCING` / `HALTED` trading-state gates |
| `BacktestEngine` Parity Harness | `src/forest/backtest/engine.ts` (bypasses risk, OMS, ledger) | `CONFLICT` (pinned tests) | Add `SimulatedBacktestEngine` + opt-in `executionEngine: 'simulated'` on `runBacktest` so legacy pinned sweep tests remain untouched |
| Event-Sourced Run Log & Deterministic Replay | `src/forest/flight-recorder/audit-ledger.ts` (flat hash-chained D1 audit rows, no replay verifier) | `NEW` (extend) | Add typed `seq`-ordered `RunEvent` log, D1 `0020_execution_run_events.sql`, pure `replayAndVerify()`, and JSONL sink for `paper-bot-daemon.mjs` |
| `NautilusKernel`, Redis `MessageBus`, `redb`, `madsim`, Live Venue Adapters | Cloudflare Workers isolates + D1 + ADR-001 | `CONFLICT` (excluded) | Out of scope — incompatible with Workers isolate model and ADR-001 paper-only constraint |

---

## 3. Decision Matrix (Phase 4 Challenge Resolution)

| Decision | Nautilus's Way | CashClaw's Way | Recommendation & Rationale |
|---|---|---|---|
| **Accounting Precision** | Rust `Quantity` / `Money` fixed-point structs | `MicroDoubleEntryLedger` (`bigint` micro-USD, `1e6` scale) | **Keep CashClaw's `MicroDoubleEntryLedger`** — already exact, double-entry, fenced for D1, and battle-tested. |
| **Pre-Trade Risk** | `RiskEngine` with notional/rate/trading-state checks | `CapitalProtectionEngine` (14 controls + Ed25519 + TWAP) | **Extend `CapitalProtectionEngine`** with `TradingState` (`ACTIVE`/`REDUCING`/`HALTED`) and per-strategy token-bucket rate limits; never build a second risk engine. |
| **Backtest Compatibility** | Single unified engine | 3,881+ tests including pinned sweep/falsification suites | **Opt-in `SimulatedBacktestEngine` + `executionEngine: 'simulated'`** preserves 100% legacy test determinism while delivering full parity. |
| **Intrabar Matching** | 3-phase loop (`OHLC`/`OLHC`/adaptive bar path + inflight latency queue) | Instant `candle.close` fill | **Adopt 3-phase loop** in pure `src/tree/execution/simulator/` with `ts_init = bar.closeTimeMs` to guarantee zero lookahead. |
| **Cross-Runtime Parity (`cashclaw-metal`)** | Single Rust/Python runtime | TS Workers core + Node ESM `paper-bot-daemon.mjs` + stdlib Python `solana-desk-py` | **Versioned JSONL `RunEvent` schema + shared stop/risk-state contract** for `paper-bot-daemon.mjs`; leave `solana-desk-py` zero-pip stdlib. |
| **PR Packaging (`--ship`)** | Monolithic crate updates | Stacked, independently verified PRs | **3 stacked PRs** (PR1: Report + `src/tree` kernel; PR2: `src/forest` + D1 `0020`; PR3: Metal + Zen Design OS UI), each passing `npm run quality:gate` + isolated `code-reviewer`. |

---

## 4. Architecture & 3-Phase Execution Flow

```mermaid
flowchart LR
    CLK["Clock (SimulatedClock / WallClock)"] --> ENG["SimulatedBacktestEngine"]
    ENG --> P1["Phase 1: Advance OHLC Bar Path & Match Resting Orders"]
    P1 --> EMU["OrderEmulator (STOP / TRAILING / OCO-OTO)"]
    EMU --> RISK["CapitalProtectionEngine (14 Controls + Rate Limit + TradingState)"]
    RISK --> OMS["PaperOrderLifecycleEngine (FSM + Idempotency + Reduce-Only)"]
    OMS --> P2["Phase 2: Enqueue Commands (LatencyModel)"]
    P2 --> P3["Phase 3: Drain Due Commands Until Quiescent"]
    P3 --> LEDGER["MicroDoubleEntryLedger (Exact BigInt)"]
    LEDGER --> LOG["Typed RunEvent Log (D1 0020 / JSONL)"]
    LOG --> VERIFY["Pure replayAndVerify() -> Bit-Identical Hash Check"]
```

---

## 5. Stacked Delivery Plan

1. **PR 1 (`feat/nautilus-core-kernel`):** This report + pure `src/tree/execution/{clock,simulator,emulator}/` + `src/tree/protection/` trading-state & per-strategy rate-limit extensions + unit & determinism tests.
2. **PR 2 (`feat/nautilus-forest-replay-d1`):** `src/forest/backtest/simulated-backtest-engine.ts` + opt-in `executionEngine: 'simulated'` + `src/forest/flight-recorder/` typed `RunEvent` log & pure `replayAndVerify()` + D1 migration `migrations/0020_execution_run_events.sql` & canonical schema manifest update.
3. **PR 3 (`feat/nautilus-metal-ui-telemetry`):** `scripts/cashclaw-metal/paper-bot-daemon.mjs` JSONL `RunEvent` sink & shared stop/risk-state parity contract + read-only Zod-validated `/api/execution/parity` telemetry endpoint + Zen Design OS V2.1 Dashboard telemetry card (en/vi i18n, semantic tokens).
