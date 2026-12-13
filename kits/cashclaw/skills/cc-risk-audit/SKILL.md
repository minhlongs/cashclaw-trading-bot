---
name: cc-risk-audit
description: "Audit the trade-bot repo and any diff for doctrine compliance: ADR-001 paper-only invariant, local-first D1 (no --remote, zero-R2), live-trading surfaces, paid Cloudflare usage, and position-sizing/Kelly risk limits. Reports findings with severity and file:line; never implements fixes."
when_to_use: "Invoke before merging anything, when reviewing a PR diff, when a new exchange/strategy/payment surface appears, or for a periodic repo compliance sweep."
category: risk
keywords: [risk, audit, adr-001, paper-only, compliance, kelly, drawdown, doctrine]
argument-hint: "[diff | repo | strategy-name]"
metadata:
  author: cashclaw
  version: "0.1.0"
---

# CashClaw Risk Audit

Read-only compliance audit. You report; you do not fix. Every finding gets severity (blocker/major/minor), `file:line`, the doctrine broken, a concrete failure scenario, and the minimal fix.

## Doctrine checklist

### 1. ADR-001 paper-only (`docs/decisions/adr-001-ccxt-workers-feasibility.md`)
- [ ] No live-order surfaces: grep added lines for `LIVE_TRADING`, `--live`, `--real-orders`, `REAL_ORDER`, `safetyMode.*LIVE` (test fixtures referencing patterns as strings are judged case-by-case).
- [ ] Exchange adapters resolve through the paper provider; no API-key-driven real execution path.
- [ ] CCXT Workers feasibility verdict (firm NO-GO for live) not regressed by new exchange code.

### 2. Local-first / zero paid Cloudflare
- [ ] `wrangler.jsonc`: no `r2_buckets`, no `images` bindings (removed in Phase 0, issue #88).
- [ ] `open-next.config.ts`: no `r2IncrementalCache`.
- [ ] No `wrangler --remote` / `db:apply:remote` in committed scripts, docs, or CI.
- [ ] No new remote D1 databases (prod at 39-DB free cap); local dev uses Miniflare.
- [ ] Worker bundle stays under the 3 MiB Free Tier cap on deploy.

### 3. Risk management (position sizing)
- [ ] Kelly criterion usage is fractional and capped (never full Kelly).
- [ ] Drawdown protection / circuit breakers intact (`src/` risk-officer surfaces).
- [ ] Portfolio limits enforced before order submission — paper or otherwise.

### 4. Data integrity
- [ ] No future data in features/labels/regime detection (signal-fence fail-closed intact).
- [ ] Backtests include fees + slippage.
- [ ] D1 migrations numbered, preflight-clean (`cashclaw-metal d1 preflight`).

### 5. Code standards
- [ ] No `: any`; no `console.log` in src/ production code; Zod on API inputs.
- [ ] Quality gate green (`cashclaw-metal gate`).

## Sweep commands

```bash
# Doctrine grep sweep (judge each hit: fixture vs real surface)
grep -rn "LIVE_TRADING\|--remote\|wrangler r2\|: any" src/ wrangler.jsonc open-next.config.ts

# Stack posture
cashclaw-metal doctor --json
cashclaw-metal d1 preflight

# Gate
cashclaw-metal gate
```

## Verdict

End every audit with: **COMPLIANT** / **COMPLIANT-WITH-NOTES** (minor findings, mergeable) / **BLOCKED** (blocker or major findings; list exactly what must change). Never soften a blocker to fit a deadline — the doctrines exist because paid-resource and live-capital mistakes are irreversible.