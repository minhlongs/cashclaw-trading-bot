import type { BotConfig, BotStatus } from './types';
import type { ExchangeConfig } from '../exchange/types';
import type { D1DatabaseLike } from '../ledger';
import type { TelemetryWriter, TradeEventType } from '../telemetry';
import type { ExchangeOrchestrator } from '@/land/exchange-orchestration';
import type { BotInstance } from './bot-instance';
export type { ExchangeOrchestrator };

export type BotEmitTelemetryFn = (type: TradeEventType, details: Record<string, unknown>) => void;

export interface BotManagerDependencies {
  onLog?: (msg: string) => void;
  onError?: (error: Error, context: string) => void;
  onBotEvent?: (botId: string, event: string, data: Record<string, unknown>) => void;
  telemetry?: TelemetryWriter;
  userId?: string;
  getOrchestrator?: () => ExchangeOrchestrator | null;
  getD1Database?: () => D1DatabaseLike | null;
}

export interface CreateBotRequest {
  id: string;
  config: BotConfig;
  exchangeConfig: ExchangeConfig;
  mode: 'paper' | 'live';
  skipPersistence?: boolean;
}

export interface CachedBot {
  bot: BotInstance;
  expiresAt: number;
  userId?: string;
}

export interface BotFactoryDelegate {
  createBotSync(req: { id: string; config: BotConfig }, userId?: string): BotInstance;
  createBot(req: CreateBotRequest, userId?: string): Promise<BotInstance>;
}

export type D1BotStatus = 'draft' | 'paper_test' | 'live_running' | 'paused' | 'error' | 'stopped';

export const toD1Status = (status: BotStatus): D1BotStatus => {
  switch (status) {
    case 'running': return 'paper_test';
    case 'paused': return 'paused';
    case 'stopped': return 'stopped';
    case 'error': return 'error';
    case 'idle': return 'draft';
  }
};
