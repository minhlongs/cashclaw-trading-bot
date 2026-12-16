import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecutionParityCard } from './execution-parity-card';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

describe('ExecutionParityCard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders empty state when no deterministic runs are recorded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { mode: 'paper_only', d1Connected: true, runs: [] } }), { status: 200 }),
    );
    render(<ExecutionParityCard />);
    await waitFor(() => expect(screen.getByText('empty')).toBeInTheDocument());
    expect(screen.getByText('paperOnlyBadge')).toBeInTheDocument();
  });

  it('renders deterministic run cards with runtime badge and tail hash', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            mode: 'paper_only',
            d1Connected: true,
            runs: [{
              runId: 'sim_bot1_42',
              botId: 'bot-1',
              sourceRuntime: 'ts_backtest',
              eventCount: 14,
              startedAtMs: 1_000,
              lastEventAtMs: 5_000,
              lastEventType: 'RUN_COMPLETED',
              tailHash: 'abcdef1234567890fedcba',
            }],
          },
        }),
        { status: 200 },
      ),
    );
    render(<ExecutionParityCard />);
    await waitFor(() => expect(screen.getByText('sim_bot1_42')).toBeInTheDocument());
    expect(screen.getByText('ts_backtest')).toBeInTheDocument();
    expect(screen.getByText('abcdef123456')).toBeInTheDocument();
  });
});
