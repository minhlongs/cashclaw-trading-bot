'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { RunSummaryRecord } from '@/forest/flight-recorder';

interface ParityApiResponse {
  readonly ok: boolean;
  readonly data?: {
    readonly mode: string;
    readonly d1Connected: boolean;
    readonly runs: readonly RunSummaryRecord[];
  };
}

export function ExecutionParityCard() {
  const t = useTranslations('dashboard.executionParity');
  const [runs, setRuns] = useState<readonly RunSummaryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadParity() {
      try {
        const res = await fetch('/api/execution/parity?limit=6', {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as ParityApiResponse;
        if (!cancelled && body.ok && body.data && Array.isArray(body.data.runs)) {
          setRuns(body.data.runs);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : t('loadError'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    loadParity();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="panel mt-6">
      <header className="panel-header">
        <div>
          <div className="panel-title flex items-center gap-2">
            <ShieldCheck size={18} className="text-profit" />
            <span>{t('title')}</span>
          </div>
          <p className="meta">{t('subtitle')}</p>
        </div>
        <div className="panel-actions">
          <span className="badge badge-success">{t('paperOnlyBadge')}</span>
        </div>
      </header>

      {loading ? (
        <div className="empty-state">
          <p className="text-secondary">{t('loading')}</p>
        </div>
      ) : error ? (
        <div className="empty-state" role="alert">
          <p className="text-loss">{error}</p>
        </div>
      ) : runs.length === 0 ? (
        <div className="empty-state">
          <p className="text-secondary">{t('empty')}</p>
        </div>
      ) : (
        <div className="grid-auto-fit mt-4 gap-3">
          {runs.map((run) => (
            <div key={run.runId} className="card">
              <div className="flex justify-between items-center mb-3">
                <span className="mono font-semibold text-sm">{run.runId}</span>
                <span className="badge badge-neutral">{run.sourceRuntime}</span>
              </div>
              <div className="grid gap-1.5 text-sm">
                <div className="flex justify-between items-center">
                  <span className="text-secondary">{t('botLabel')}</span>
                  <span className="mono">{run.botId}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-secondary">{t('eventsLabel')}</span>
                  <span className="mono font-semibold">{run.eventCount}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-secondary">{t('tailHashLabel')}</span>
                  <span className="mono">{run.tailHash.slice(0, 12)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
