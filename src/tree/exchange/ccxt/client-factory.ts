import ccxt, { type Exchange as CCXTExchange } from 'ccxt';
import type { CCXTConfig, ExchangeConstructors } from './client-types';

export const ADR_001_LIVE_LOCK_ERROR =
  'ADR-001: Live CCXT execution is permanently locked (PAPER_ONLY). Set sandbox: true for isolated test harnesses.';

export function assertCCXTSandboxOnly(sandbox?: boolean): void {
  if (sandbox !== true) {
    throw new Error(ADR_001_LIVE_LOCK_ERROR);
  }
}

export function createExchangeInstance(config: CCXTConfig): CCXTExchange {
  assertCCXTSandboxOnly(config.sandbox);

  const name = config.exchange.charAt(0).toUpperCase() + config.exchange.slice(1);
  const namespace = ccxt as unknown as ExchangeConstructors;
  const ExchangeClass = namespace[name];
  if (!ExchangeClass) throw new Error(`Unsupported exchange: ${config.exchange}`);

  return new ExchangeClass({
    apiKey: config.apiKey || '',
    secret: config.apiSecret || '',
    password: config.password,
    sandbox: true,
    enableRateLimit: true,
  });
}
