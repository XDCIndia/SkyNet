'use client';

import { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Radar } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import ClientDiversity from '@/components/stats/ClientDiversity';
import { LoadingState } from '@/components/ui/LoadingState';
import type { ClientDiversityGroup, SuperminorityRisk } from '@/lib/clients';
import type { DiversityTrendSeries } from '@/lib/client-diversity-history';
import { ICON_CARD } from '@/lib/design-tokens';

// Defer echarts out of the initial bundle — same pattern as StatsNodeMap on /stats.
const DiversityTrendChart = dynamic(() => import('@/components/clients/DiversityTrendChart'), {
  ssr: false,
  loading: () => <LoadingState variant="skeleton" height={320} />,
});

const POLL_INTERVAL_MS = 60_000;
const DAY_OPTIONS = [30, 90] as const;

const NETWORK_LABELS: Record<number, string> = {
  50: 'XDC Mainnet',
  51: 'XDC Apothem',
  5151: 'XDC Devnet',
};

function chainLabel(chainId: number): string {
  return NETWORK_LABELS[chainId] ?? `Network ${chainId}`;
}

interface DiversityResponse {
  scope: { chainId: number | null; days: number };
  chains: number[];
  total: number;
  groups: ClientDiversityGroup[];
  superminority: SuperminorityRisk | null;
  trend: DiversityTrendSeries[];
  snapshotsRecorded: boolean;
  generatedAt: string;
}

/**
 * /clients/diversity content (issue #476): the standalone client-diversity
 * radar — live distribution panel (with the superminority banner the shared
 * ClientDiversity component renders), a daily-snapshot trend chart and a
 * 30/90-day window toggle, with an optional per-network scope.
 */
export default function DiversityPageContent() {
  const [days, setDays] = useState<number>(90);
  const [net, setNet] = useState<number | 'all'>('all');
  const [data, setData] = useState<DiversityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (windowDays: number, scope: number | 'all') => {
    try {
      const qs = new URLSearchParams({ days: String(windowDays) });
      if (scope !== 'all') qs.set('net', String(scope));
      const res = await fetch(`/api/v1/clients/diversity?${qs}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json?.success) throw new Error(json?.error ?? 'Request failed');
      setData(json.data as DiversityResponse);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    load(days, net);
    const timer = setInterval(() => load(days, net), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [days, net, load]);

  const contextLabel = net === 'all' ? 'All networks' : chainLabel(net);

  return (
    <DashboardLayout>
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Radar className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Client Diversity</h1>
          </div>
          <div className="flex items-center gap-2">
            {/* Network scope */}
            <select
              aria-label="Network"
              value={net === 'all' ? 'all' : String(net)}
              onChange={e => setNet(e.target.value === 'all' ? 'all' : Number(e.target.value))}
              className="bg-[var(--bg-input)] border border-[var(--border-card)] rounded-xl px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="all">All networks</option>
              {(data?.chains ?? []).map(id => (
                <option key={id} value={id}>
                  {chainLabel(id)}
                </option>
              ))}
            </select>
            {/* Trend window */}
            <div role="group" aria-label="Trend window" className="flex rounded-xl overflow-hidden border border-[var(--border-card)]">
              {DAY_OPTIONS.map(option => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setDays(option)}
                  aria-pressed={days === option}
                  className={`px-3 py-1.5 text-xs font-medium ${
                    days === option
                      ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]'
                      : 'bg-[var(--bg-input)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {option}d
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading && !data ? (
          <div className="space-y-4">
            <LoadingState variant="skeleton" height={140} />
            <LoadingState variant="skeleton" height={360} />
          </div>
        ) : error && !data ? (
          <div role="alert" className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 text-center space-y-3">
            <p className="text-base font-medium text-[var(--critical)]">
              Failed to load client diversity data
            </p>
            <p className="text-sm text-[var(--text-tertiary)]">{error}</p>
            <button
              type="button"
              onClick={() => load(days, net)}
              className="px-4 py-2 rounded-xl text-sm font-medium text-[var(--text-primary)] bg-[var(--accent-blue)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
            >
              Retry
            </button>
          </div>
        ) : data ? (
          <>
            {/* Live distribution — includes the >66% superminority banner */}
            <ClientDiversity groups={data.groups} context={contextLabel} />

            {/* Historical trend */}
            <section
              aria-label="Client diversity trend"
              className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
            >
              <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
                <h2 className="text-base font-medium text-[var(--text-primary)]">
                  Share trend · {days} days · {contextLabel}
                </h2>
                {!data.snapshotsRecorded && data.trend.length === 0 && (
                  <span className="text-xs text-[var(--text-tertiary)]">
                    Snapshots not enabled yet (migration pending)
                  </span>
                )}
              </div>
              <DiversityTrendChart series={data.trend} />
            </section>
          </>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
