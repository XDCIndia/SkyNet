'use client';

import { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { RefreshCw, Scale } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { LoadingState } from '@/components/ui/LoadingState';
import ConcentrationBars from '@/components/decentralization/ConcentrationBars';
import HostingConcentrationPanel from '@/components/decentralization/HostingConcentrationPanel';
import { ICON_CARD } from '@/lib/design-tokens';
import type { ConcentrationReport, DecentralizationReport } from '@/lib/decentralization';
import type { DecentralizationTrendPoint } from '@/lib/decentralization-db';
import type { SanctionsScreeningStat } from '@/lib/sanctions-screening';

// Defer echarts out of the initial bundle — same pattern as StatsNodeMap.
const GeoConcentrationMap = dynamic(
  () => import('@/components/decentralization/GeoConcentrationMap'),
  { ssr: false, loading: () => <LoadingState variant="skeleton" height={320} /> }
);
const DecentralizationTrendChart = dynamic(
  () => import('@/components/decentralization/DecentralizationTrendChart'),
  { ssr: false, loading: () => <LoadingState variant="skeleton" height={320} /> }
);

const REFRESH_INTERVAL = 60_000;
const HISTORY_DAYS = 90;

type ReportData = DecentralizationReport & {
  historyAvailable: boolean;
  history: DecentralizationTrendPoint[];
  /** Sanctions-screening transparency stat (issue #669). */
  sanctionsScreening?: SanctionsScreeningStat;
};

function scoreColor(score: number): string {
  if (score >= 70) return 'text-[var(--success)]';
  if (score >= 40) return 'text-[var(--warning)]';
  return 'text-[var(--error)]';
}

function levelBadge(level: ConcentrationReport['level']) {
  const styles: Record<string, string> = {
    low: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/30',
    moderate: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/30',
    high: 'bg-[var(--error)]/10 text-[var(--error)] border-[var(--error)]/30',
  };
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded-xl text-xs font-medium border ${styles[level]}`}>
      {level}
    </span>
  );
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4">
      <p className="text-xs text-[var(--text-secondary)]">{label}</p>
      <p className="mt-1 text-2xl font-medium tabular-nums text-[var(--text-primary)]">{value}</p>
      {hint && <p className="mt-1 text-xs text-[var(--text-muted)]">{hint}</p>}
    </div>
  );
}

/**
 * /network/decentralization — public Network Decentralization Index
 * (issue #434). Reads /api/v1/network/decentralization: stake Nakamoto
 * coefficient, stake Gini, geo/ISP concentration, client diversity and the
 * composite censorship-resistance score, plus historical trends from the
 * daily snapshot rollup. The hosting/ASN concentration panel (issue #644)
 * self-fetches /api/v1/network/concentration.
 */
export default function DecentralizationPage() {
  const [report, setReport] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/network/decentralization?days=${HISTORY_DAYS}`, {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.success) throw new Error(body?.error || 'Unexpected response');
      setReport(body.data);
      setError(null);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load decentralization data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReport();
    const id = setInterval(fetchReport, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchReport]);

  const stake = report?.stake ?? null;
  const censorship = report?.censorshipResistance ?? null;

  return (
    <DashboardLayout>
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Scale className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">
              Network Decentralization
            </h1>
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

        {loading && !report && <LoadingState variant="skeleton" height={320} />}
        {error && (
          <p className="text-sm text-[var(--error)]" role="alert">
            {error}
          </p>
        )}

        {report && censorship && (
          <>
            {/* Headline metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4">
                <p className="text-xs text-[var(--text-secondary)]">Censorship Resistance</p>
                <p className={`mt-1 text-2xl font-medium tabular-nums ${scoreColor(censorship.score)}`}>
                  {censorship.score}
                  <span className="text-sm text-[var(--text-muted)]"> / 100</span>
                </p>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Composite of stake, client, geo and ISP distribution
                </p>
              </div>
              <StatCard
                label="Nakamoto Coefficient"
                value={stake ? String(stake.nakamotoCoefficient) : '—'}
                hint={
                  stake
                    ? `>${stake.supermajorityCoefficient} validators control >⅔ of stake`
                    : 'No masternode stake data available'
                }
              />
              <StatCard
                label="Stake Gini"
                value={stake ? stake.gini.toFixed(3) : '—'}
                hint="0 = equal stake, →1 = concentrated"
              />
              <StatCard
                label="Dominant Client"
                value={
                  report.clients.dominant
                    ? `${report.clients.dominant.name} ${report.clients.dominant.pct}%`
                    : '—'
                }
                hint={`${report.clients.totalNodes} live nodes · ${report.clients.groups.length} clients`}
              />
            </div>

            {report.clients.superminority && (
              <p className="text-sm px-3 py-2 rounded-xl bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/30" role="alert">
                Superminority risk: {report.clients.superminority.name} runs on{' '}
                {report.clients.superminority.pct}% of live nodes — a bug in that client could
                halt the chain.
              </p>
            )}

            {/* Client diversity */}
            <section
              aria-label="Client diversity"
              className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
            >
              <h2 className="text-base font-medium text-[var(--text-primary)] mb-3">
                Client Diversity
              </h2>
              <ul className="space-y-2">
                {report.clients.groups.map(g => (
                  <li key={g.key}>
                    <div className="flex items-center gap-2 text-sm">
                      <span className="w-28 truncate text-[var(--text-primary)]">{g.name}</span>
                      <span className="flex-1 h-2 rounded-full bg-[var(--bg-hover)] overflow-hidden">
                        <span
                          className="block h-full rounded-full bg-[var(--accent-blue)]"
                          style={{ width: `${Math.max(2, g.pct)}%` }}
                        />
                      </span>
                      <span className="w-28 text-right text-xs tabular-nums text-[var(--text-secondary)]">
                        {g.count} · {g.pct}%
                      </span>
                    </div>
                  </li>
                ))}
                {report.clients.groups.length === 0 && (
                  <li className="text-sm text-[var(--text-muted)]">No live nodes reporting.</li>
                )}
              </ul>
            </section>

            {/* Geo + ISP concentration */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <section
                aria-label="Geographic concentration"
                className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <h2 className="text-base font-medium text-[var(--text-primary)]">
                    Geographic Concentration
                  </h2>
                  <span className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                    HHI {report.geo.hhi.toFixed(3)} {levelBadge(report.geo.level)}
                  </span>
                </div>
                <GeoConcentrationMap
                  countries={report.geo.entries
                    .filter(e => e.key !== 'Unknown')
                    .map(e => ({ code: e.key, count: e.count, share: e.share }))}
                />
                <p className="mt-3 mb-2 text-xs text-[var(--text-muted)]">
                  {report.geo.total} unique peers across {report.geo.uniqueKeys} countries
                </p>
                <ConcentrationBars report={report.geo} />
              </section>

              <section
                aria-label="ISP and ASN concentration"
                className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <h2 className="text-base font-medium text-[var(--text-primary)]">
                    ISP / ASN Concentration
                  </h2>
                  <span className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                    HHI {report.isp.hhi.toFixed(3)} {levelBadge(report.isp.level)}
                  </span>
                </div>
                <p className="mb-3 text-xs text-[var(--text-muted)]">
                  {report.isp.total} unique peers across {report.isp.uniqueKeys} networks
                </p>
                <ConcentrationBars report={report.isp} />
              </section>
            </div>

            {/* Hosting / ASN concentration analytics (issue #644) */}
            <HostingConcentrationPanel />

            {/* Top stake holders */}
            {stake && stake.topHolders.length > 0 && (
              <section
                aria-label="Top stake holders"
                className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
              >
                <h2 className="text-base font-medium text-[var(--text-primary)] mb-1">
                  Stake Distribution
                </h2>
                <p className="mb-3 text-xs text-[var(--text-muted)]">
                  {stake.masternodeCount} masternodes · {stake.totalStakeXdc.toLocaleString()} XDC
                  staked
                </p>
                <ConcentrationBars
                  report={{
                    total: stake.masternodeCount,
                    uniqueKeys: stake.masternodeCount,
                    hhi: 0,
                    level: 'low',
                    top: null,
                    entries: stake.topHolders.map(h => ({
                      key: h.address,
                      count: Math.round(h.stakeXdc),
                      share: h.share,
                    })),
                  }}
                  limit={5}
                />
              </section>
            )}

            {/* Sanctions-screening transparency stat (issue #669) */}
            {report.sanctionsScreening && (
              <section
                aria-label="Sanctions screening"
                className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
              >
                <div className="flex items-center justify-between gap-2 mb-3">
                  <h2 className="text-base font-medium text-[var(--text-primary)]">
                    Sanctions Screening
                  </h2>
                  {report.sanctionsScreening.flaggedValidatorCount > 0 && (
                    <span
                      className="inline-block px-1.5 py-0.5 rounded-xl text-xs font-medium border bg-[var(--error)]/10 text-[var(--error)] border-[var(--error)]/30"
                      role="alert"
                    >
                      {report.sanctionsScreening.flaggedValidatorCount} flagged validator
                      {report.sanctionsScreening.flaggedValidatorCount === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                {report.sanctionsScreening.storageReady ? (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <StatCard
                      label="Last Screening"
                      value={
                        report.sanctionsScreening.lastScreenedAt
                          ? new Date(report.sanctionsScreening.lastScreenedAt).toLocaleString()
                          : '—'
                      }
                      hint={
                        report.sanctionsScreening.lastScreenedAt
                          ? undefined
                          : 'The screening worker has not run yet'
                      }
                    />
                    <StatCard
                      label="Addresses Screened"
                      value={
                        report.sanctionsScreening.addressesScreened != null
                          ? report.sanctionsScreening.addressesScreened.toLocaleString()
                          : '—'
                      }
                      hint="Validator coinbase/owner + fleet peer coinbases"
                    />
                    <StatCard
                      label="Flagged Addresses"
                      value={String(report.sanctionsScreening.flaggedActiveCount)}
                      hint={`${report.sanctionsScreening.flaggedValidatorCount} in the validator set`}
                    />
                  </div>
                ) : (
                  <p className="text-sm text-[var(--text-muted)]">
                    Screening not available — migration 203 (sanctions_screening) has not been
                    applied.
                  </p>
                )}
              </section>
            )}

            {/* Historical trend */}
            <section
              aria-label="Historical trends"
              className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
            >
              <h2 className="text-base font-medium text-[var(--text-primary)] mb-3">
                Historical Trends
              </h2>
              {report.history.length > 0 ? (
                <DecentralizationTrendChart history={report.history} />
              ) : (
                <p className="text-sm text-[var(--text-muted)]">
                  {report.historyAvailable
                    ? 'No snapshots yet — the daily rollup (cron /api/cron/decentralization-snapshot) has not run.'
                    : 'History not available — migration 153 (decentralization_snapshots) has not been applied.'}
                </p>
              )}
            </section>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
