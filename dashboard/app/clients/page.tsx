'use client';

import { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Boxes, RefreshCw } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import type { ChainAdoption, ClientAdoptionReport } from '@/lib/client-adoption';
import { ICON_CARD } from '@/lib/design-tokens';

// Defer echarts out of the initial bundle — same pattern as StatsNodeMap.
const ChainAdoptionChart = dynamic(() => import('@/components/clients/ChainAdoptionChart'), {
  ssr: false,
  loading: () => <div className="h-[140px] bg-[var(--bg-hover)] rounded-xl animate-pulse" />,
});

const REFRESH_INTERVAL = 60_000;

function StaleBadge() {
  return (
    <span className="ml-1.5 inline-block px-1.5 py-0.5 rounded-xl text-xs font-medium bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/30 align-middle">
      stale
    </span>
  );
}

function ChainCard({ chain, staleDays }: { chain: ChainAdoption; staleDays: number }) {
  return (
    <section
      aria-label={`Client versions on ${chain.label}`}
      className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
    >
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <h2 className="text-base font-medium text-[var(--text-primary)]">{chain.label}</h2>
        <span className="text-xs text-[var(--text-secondary)]">
          {chain.totalNodes} node{chain.totalNodes === 1 ? '' : 's'}
        </span>
      </div>

      <ChainAdoptionChart chain={chain} />

      <ul className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2.5">
        {chain.clients.map(c => (
          <li key={c.key} className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-[var(--text-primary)] truncate">
                {c.name}
              </span>
              <span className="ml-auto text-xs tabular-nums text-[var(--text-secondary)] whitespace-nowrap">
                {c.count} · {c.pct}%
              </span>
            </div>
            <p className="mt-0.5 pl-[2px] text-xs font-mono text-[var(--text-tertiary)]">
              {c.versions.slice(0, 4).map(v => (
                <span key={v.version} className="mr-2 whitespace-nowrap">
                  {v.version} ×{v.count}
                  {v.stale && <StaleBadge />}
                </span>
              ))}
              {c.versions.length > 4 && (
                <span className="text-[var(--text-muted)]">+{c.versions.length - 4} more</span>
              )}
            </p>
          </li>
        ))}
      </ul>

      <p className="mt-3 text-xs text-[var(--text-muted)]">
        A version is stale when a newer release of the same client has been seen on the
        network for {staleDays}+ day{staleDays === 1 ? '' : 's'}.
      </p>
    </section>
  );
}

/**
 * /clients — client version adoption tracker (issue #490). Reads the
 * /api/v1/clients/adoption aggregate (per chain, per client: version
 * histogram, share %, stale flags).
 */
export default function ClientsPage() {
  const [report, setReport] = useState<ClientAdoptionReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/clients/adoption', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.success) throw new Error(body?.error || 'Unexpected response');
      setReport(body.data);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load client adoption data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReport();
    const id = setInterval(fetchReport, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchReport]);

  return (
    <DashboardLayout>
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Boxes className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Client Versions</h1>
          </div>
          <button
            type="button"
            onClick={fetchReport}
            className="flex items-center gap-2 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl text-sm text-[var(--text-primary)] transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>

        {error && (
          <div role="alert" className="p-4 rounded-xl bg-[var(--critical)]/10 border border-[var(--critical)]/30 text-[var(--critical)] text-sm">
            {error}
            <button type="button" onClick={fetchReport} className="ml-2 underline">Retry</button>
          </div>
        )}

        {loading && !report ? (
          <div className="space-y-4">
            <div className="h-48 bg-[var(--bg-hover)] rounded-xl animate-pulse" />
            <div className="h-48 bg-[var(--bg-hover)] rounded-xl animate-pulse" />
          </div>
        ) : report && report.chains.length === 0 ? (
          <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 text-center text-sm text-[var(--text-tertiary)]">
            No live nodes reporting client versions right now.
          </div>
        ) : report ? (
          <>
            {!report.snapshotHistory && (
              <div className="p-3 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30 text-[var(--warning)] text-xs">
                Daily snapshot history is not available yet — stale flags activate once the
                client-version snapshot cron has run (migration 103).
              </div>
            )}
            {report.chains.map(chain => (
              <ChainCard key={chain.chainId ?? 'unknown'} chain={chain} staleDays={report.staleDays} />
            ))}
          </>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
