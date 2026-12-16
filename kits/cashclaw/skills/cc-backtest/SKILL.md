---
name: cc-backtest
description: "Run and validate backtests in the trade-bot repo with fees and slippage, against the coverage floors and the falsification bridge: strategy modules in src/tree/quantlib, forest-layer evaluation, IC/IR analysis, and honest metric reporting."
when_to_use: "Invoke when backtesting a strategy, validating an alpha candidate, running walk-forward or falsification sweeps, or checking coverage floors on quant code."
category: research
keywords: [backtest, strategy, quantlib, falsification, walk-forward, coverage, ic, ir]
argument-hint: "[strategy-name | alpha-id | sweep]"
metadata:
  author: cashclaw
  version: "0.1.0"
---

# CashClaw Backtest & Validation

Every backtest in this repo follows the same contract: **fees + configurable slippage, no future data, honest verdicts, coverage floors held.** PAPER/BACKTEST ONLY (ADR-001).

## Where the pieces live

| Piece | Path |
|---|---|
| Strategy functions (parameter-aware) | `src/tree/quantlib/` |
| Strategy tests (100% floor) | co-located `*.test.ts` under `src/tree/quantlib/` |
| Research contracts (hypothesis, provenance, compiler) | `src/tree/research/` |
| Composition eval, sweep artifacts, falsification bridge | `src/forest/alpha/` |
| Paper-forward accounting | `src/tree/paper-forward/` |
| Seed/demo drivers | `scripts/` (e.g. `zoo-phase3-falsify.ts`) |

## Procedure

1. **Implement or locate the strategy** in `src/tree/quantlib/` — typed (no `: any`), pure where the tree layer demands it, deterministic seeds for anything stochastic.
2. **Unit tests at the floor**: `src/tree/quantlib/**` holds 100% statement/branch/function/line. Run `npx vitest run --coverage src/tree/quantlib` and check the numbers before moving on.
3. **Backtest through the forest evaluation seam** with fees and slippage enabled (`resolveStressConfig` pattern). A backtest without costs is invalid — state the fee/slippage assumptions in the report.
4. **Walk-forward / falsification** for alpha candidates: use the committed manifests and the zoo falsification bridge (`npm run zoo:falsify` pattern). Three-terminal verdicts (alive / falsified / not-evaluable), Σ≡N enforced, fail-closed.
5. **Pin artifacts**: committed JSON/markdown artifacts are byte-for-byte pinned by consistency tests — regenerate, don't hand-edit.
6. **Full gate**: `npm test` then `npm run quality:gate` green before declaring done.

## Reporting contract

Every result states:
- sample window + universe (e.g. "3-symbol Binance 1d panel, 730 bars"),
- costs applied (fee bps, slippage model),
- metrics (return, drawdown, IC/IR where applicable) **with the bad ones included**,
- verdict + external-validity caveat (equity-designed alphas on a crypto panel = pipeline demonstration, not a tradable conclusion — precedent: `docs/zoo-seed-falsification-report.md`).

## Hard rules

- Never use future data in features, labels, regime detection, or execution.
- Never wire a backtest path to a live exchange adapter; the paper provider is the only execution surface.
- Never lower a coverage threshold or skip a failing test to "get green" — fix the code or the test.
- Local data only: cached panels and local D1; no paid market-data APIs.