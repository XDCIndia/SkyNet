'use client';

import { useCallback, useEffect, useState } from 'react';
import ConcentrationBars from '@/components/decentralization/ConcentrationBars';
import type { ConcentrationLevel } from '@/lib/decentralization';
import type { HostingConcentrationReport } from '@/lib/hosting-concentration';

const REFRESH_INTERVAL = 60_000;

type ApiData =
  | (HostingConcentrationReport & { available: true })
  | { available: false };

function levelBadge(level: ConcentrationLevel | null) {
  if (!level) return <span className="text-xs text-[var(--text-muted)]">not measured</span>;
  const styles: Record<string, string> = {
    low: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/30',
    moderate: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/30',
    high: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/30',
  };
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded-xl text-xs font-medium border ${styles[level]}`}>
      {level}
    </span>
  );
}

function scoreColor(score: number): string {
  if (score >= 70) return 'text-[var(--success)]';
  if (score >= 40) return 'text-[var(--warning)]';
  return 'text-[var(--critical)]';
}

/**
 * Hosting / ASN concentration panel (issue #644). Self-fetching client
 * component reading /api/v1/network/concentration: per-provider and per-ASN
 * HHI across the active fleet and unique peers, plus the concentration
 * contra-score (higher = more hosting-diverse).
 */
export default function HostingConcentrationPanel() {
  const [data, setData] = useState<ApiData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/network/concentration', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.success) throw new Error(body?.error || 'Unexpected response');
      setData(body.data);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load hosting concentration data');
    }
  }, []);

  useEffect(() => {
    fetchReport();
    const id = setInterval(fetchReport, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchReport]);

  return (
    <section
      aria-label="Hosting and ASN concentration"
      className="card-xdc"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 className="text-base font-medium text-[var(--text-primary)]">
          Hosting / ASN Concentration
        </h2>
        {data?.available && (
          <span className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            Contra-score{' '}
            <span className={`text-sm font-medium tabular-nums ${scoreColor(data.contraScore.score)}`}>
              {data.contraScore.score}/100
            </span>
            {levelBadge(data.contraScore.level)}
          </span>
        )}
      </div>

      {error && (
        <p className="text-sm text-[var(--critical)]" role="alert">
          {error}
        </p>
      )}
      {!error && !data && (
        <p className="text-sm text-[var(--text-muted)]">Loading…</p>
      )}
      {data && !data.available && (
        <p className="text-sm text-[var(--text-muted)]">
          Hosting analytics not available yet — the geo-enrichment worker has not
          populated the ASN columns (migration 157) or peer snapshots are missing.
        </p>
      )}

      {data?.available && (
        <>
          <p className="mb-3 text-xs text-[var(--text-muted)]">
            Higher contra-score = more hosting-diverse. Fleet coverage:{' '}
            {data.fleet.provider.enriched}/{data.fleet.provider.total} nodes with provider data.
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 className="text-sm font-medium text-[var(--text-primary)]">
                  Fleet Hosting Providers
                </h3>
                <span className="text-xs text-[var(--text-secondary)]">
                  HHI {data.fleet.provider.hhi.toFixed(3)}
                </span>
              </div>
              <ConcentrationBars report={data.fleet.provider} />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 className="text-sm font-medium text-[var(--text-primary)]">
                  Peer Networks (ASN)
                </h3>
                <span className="text-xs text-[var(--text-secondary)]">
                  HHI {data.peers.asn.hhi.toFixed(3)}
                </span>
              </div>
              <ConcentrationBars report={data.peers.asn} />
            </div>
          </div>
        </>
      )}
    </section>
  );
}
