"""Read-only desk configuration sharing the exact camelCase schema with TypeScript.

100% non-custodial: this module NEVER reads, stores, or accepts private keys.
Config is frozen at runtime so no trading loop or LLM can mutate risk limits.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Mapping

PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com"


def read_env(name: str, default: str | None = None, env_file: Path | str = ".env") -> str | None:
    """Read an environment variable from os.environ or a local .env file."""
    val = os.environ.get(name)
    if val is not None and val != "":
        return val
    path = Path(env_file)
    if path.is_file():
        for raw_line in path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return default


@dataclass(frozen=True)
class DeskConfig:
    """Immutable Solana DevWatch desk configuration (exact camelCase schema keys)."""

    # Execution mode & capital limits (100% non-custodial, paper by default)
    paperMode: bool = True
    ticketUsd: float = 25.0
    dailyLossLimitUsd: float = 50.0
    maxOpenPositions: int = 5
    maxEntriesPerDay: int = 6
    cooldownHours: float = 24.0

    # Deterministic 17-check entry door thresholds
    minLiquidityUsd: float = 30000.0
    minAgeMinutes: float = 30.0
    maxAgeHours: float = 48.0
    maxDevHoldPct: float = 5.0
    maxTop10HoldPct: float = 35.0
    minLpLockedPct: float = 80.0
    maxRiskScore: float = 40.0
    maxInsiders: int = 0
    maxTicketShare: float = 0.01
    minConfidence: float = 0.7

    # Causal on-chain exit tripwires
    devSellArmMinPct: float = 0.5
    devSellTriggerDropPct: float = 25.0
    top10ExitTriggerDropPct: float = 20.0
    top10GoneCount: int = 3
    lpDropTriggerPct: float = 30.0
    priceStopLossPct: float = 30.0
    takeProfitPct: float = 80.0
    takeProfitFrac: float = 0.5
    trailingStopPct: float = 25.0
    timeStopHours: float = 24.0
    timeStopMinPct: float = 15.0

    # Polling, execution realism & budget caps
    pollIntervalSec: float = 15.0
    reactionDelaySec: float = 15.0
    priorityFeeSol: float = 0.0005
    dailyXaiBudgetUsd: float = 2.0
    pulseEveryMin: float = 60.0
    pulseFadingSellFrac: float = 0.5

    # Local $0/day Qwen4 & opt-in xAI / RPC endpoints
    qwenBaseUrl: str = "http://127.0.0.1:8091/v1"
    qwenTimeoutMs: int = 4000
    xaiModel: str = "grok-4.7"
    rpcUrl: str = PUBLIC_SOLANA_RPC

    # Data directory for positions.json, trades.csv, checks.csv, costs.csv, pending.json
    dataDir: str = "."

    def data_path(self, filename: str) -> Path:
        return Path(self.dataDir) / filename

    @property
    def positions_path(self) -> Path:
        return self.data_path("positions.json")

    @property
    def trades_path(self) -> Path:
        return self.data_path("trades.csv")

    @property
    def checks_path(self) -> Path:
        return self.data_path("checks.csv")

    @property
    def costs_path(self) -> Path:
        return self.data_path("costs.csv")

    @property
    def pending_path(self) -> Path:
        return self.data_path("pending.json")


_VALID_KEYS = {f.name for f in fields(DeskConfig)}
_FORBIDDEN_KEY_FRAGMENTS = ("private", "secret", "seed", "mnemonic", "keypair")

# Exact 22 canonical keys shared with TypeScript solana-guard-config.schema.json
SHARED_CONFIG_KEYS: tuple[str, ...] = (
    "paperMode",
    "ticketUsd",
    "dailyLossLimitUsd",
    "maxOpenPositions",
    "minLiquidityUsd",
    "minAgeMinutes",
    "maxAgeHours",
    "maxDevHoldPct",
    "maxTop10HoldPct",
    "minLpLockedPct",
    "devSellArmMinPct",
    "devSellTriggerDropPct",
    "top10ExitTriggerDropPct",
    "lpDropTriggerPct",
    "priceStopLossPct",
    "timeStopHours",
    "pollIntervalSec",
    "reactionDelaySec",
    "priorityFeeSol",
    "dailyXaiBudgetUsd",
    "qwenBaseUrl",
    "qwenTimeoutMs",
)


def to_shared_dict(cfg: DeskConfig) -> dict[str, Any]:
    """Export ONLY the 22 canonical shared schema keys for TS loadSolanaGuardConfig()."""
    return {key: getattr(cfg, key) for key in SHARED_CONFIG_KEYS}


def load_config(
    config_path: str | Path | None = None,
    overrides: Mapping[str, Any] | None = None,
) -> DeskConfig:
    """Load a frozen DeskConfig from optional JSON file + overrides + env vars."""
    merged: dict[str, Any] = {}

    if config_path is not None:
        path = Path(config_path)
        if not path.is_file():
            raise FileNotFoundError(f"Config file not found: {path}")
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("Config JSON must be an object")
        merged.update(raw)

    if overrides:
        merged.update(overrides)

    # Non-custodial guard: reject any key that looks like a wallet secret
    for key in merged:
        lower = key.lower()
        if any(frag in lower for frag in _FORBIDDEN_KEY_FRAGMENTS):
            raise ValueError(f"Non-custodial violation: forbidden config key '{key}'")
        if key not in _VALID_KEYS:
            raise ValueError(f"Unknown config key '{key}'")

    if "rpcUrl" not in merged:
        env_rpc = read_env("SOLANA_RPC_URL") or read_env("RPC_URL")
        if env_rpc:
            merged["rpcUrl"] = env_rpc

    if "dailyXaiBudgetUsd" not in merged:
        env_budget = read_env("DAILY_XAI_BUDGET_USD")
        if env_budget is not None:
            merged["dailyXaiBudgetUsd"] = float(env_budget)

    if "qwenBaseUrl" not in merged:
        env_qwen = read_env("QWEN_BASE_URL")
        if env_qwen:
            merged["qwenBaseUrl"] = env_qwen

    if "dataDir" not in merged:
        env_data_dir = read_env("SOLANA_DATA_DIR")
        if env_data_dir:
            merged["dataDir"] = env_data_dir

    return DeskConfig(**merged)


DEFAULT_CONFIG = load_config()
