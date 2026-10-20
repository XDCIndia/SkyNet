'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import DashboardLayout from '@/components/DashboardLayout';
import {
  HeartPulse, RefreshCw, Search, ShieldCheck, AlertTriangle, Activity,
} from 'lucide-react';

/**
 * /masternodes/scorecard — public validator health scorecard (issue #430).
 *
 * Renders GET /api/v1/validators/health-scorecard: a composite 0-100 health
 * score (graded A-F) per validator built from sealing uptime
 * (skynet.sealing_stats), penalty history (skynet.penalty_events) and the
 * live XDPoS masternode set. The API degrades each source independently —
 * the page surfaces storageReady / penaltiesReady / chainAvailable so a
 * degraded backend never looks like a healthy one.
 */

type Grade = 'A' | 'B' | 'C' | 'D' | 'F';

interface HealthComponent {
  score: number | null;
  weight: number;
  detail: string;
}

interface ScorecardEntry {
  rank: number;
  masternode: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized' | 'unknown';
  score: number;
  grade: Grade;
  uptimePct: number | null;
  components: {
    uptime: HealthComponent;
    penalties: HealthComponent;
    status: HealthComponent;
  };
  stake: string | null;
  owner: string | null;
  /** #1156: 0-100 rank vs the active set over the last N epochs; null = not enough data. */
  percentiles?: { signingRate: number | null; sealShare: number | null; healthScore: number | null };
}

interface ScorecardSummary {
  validatorCount: number;
  averageScore: number;
  gradeDistribution: Record<Grade, number>;
  healthyCount: number;
  atRiskCount: number;
  penalizedCount: number;
}

interface ScorecardResponse {
  success: boolean;
  data?: {
    status: 'ok' | 'no_data';
    window: { days: number; epochs: number };
    storageReady: boolean;
    penaltiesReady: boolean;
    chainAvailable: boolean;
    epoch: number | null;
    validators: ScorecardEntry[];
    summary: ScorecardSummary;
  };
  error?: string;
}

const GRADE_BADGE: Record<Grade, string> = {
  A: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
  B: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
  C: 'border-amber-500/40 bg-amber-500/10 text-amber-500',
  D: 'border-orange-500/40 bg-orange-500/10 text-orange-500',
  F: 'border-red-500/40 bg-red-500/10 text-red-500',
};

const GRADE_BAR: Record<Grade, string> = {
  A: 'bg-emerald-500',
  B: 'bg-sky-500',
  C: 'bg-amber-500',
  D: 'bg-orange-500',
  F: 'bg-red-500',
};

const STATUS_BADGE: Record<ScorecardEntry['status'], string> = {
  active: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
  standby: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
  penalized: 'border-red-500/40 bg-red-500/10 text-red-500',
  unknown: 'border-slate-500/40 bg-slate-500/10 text-slate-400',
};

const WINDOW_OPTIONS = [7, 30, 90];

function shortAddress(addr: string): string {
  return addr.length > 14 ? `${addr.slice(0, 8)}…${addr.slice(-6)}` : addr;
}

export default function ValidatorHealthScorecardPage() {
  const [days, setDays] = useState(30);
  const [entries, setEntries] = useState<ScorecardEntry[]>([]);
  const [summary, setSummary] = useState<ScorecardSummary | null>(null);
  const [meta, setMeta] = useState<{
    storageReady: boolean;
    penaltiesReady: boolean;
    chainAvailable: boolean;
    epoch: number | null;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [gradeFilter, setGradeFilter] = useState<Grade | 'all'>('all');

  const load = useCallback(async (windowDays: number) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/validators/health-scorecard?days=${windowDays}`, {
        cache: 'no-store',
      });
      const body: ScorecardResponse = await res.json();
      if (!res.ok || !body.success || !body.data) {
        throw new Error(body.error ?? `Failed to load the scorecard (${res.status})`);
      }
      setEntries(body.data.validators);
      setSummary(body.data.summary);
      setMeta({
        storageReady: body.data.storageReady,
        penaltiesReady: body.data.penaltiesReady,
        chainAvailable: body.data.chainAvailable,
        epoch: body.data.epoch,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(days);
  }, [days, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (gradeFilter !== 'all' && e.grade !== gradeFilter) return false;
      if (!q) return true;
      return (
        e.xdcAddress.toLowerCase().includes(q) ||
        e.masternode.toLowerCase().includes(q) ||
        e.owner?.toLowerCase().includes(q)
      );
    });
  }, [entries, search, gradeFilter]);

  const degradedNotes: string[] = [];
  if (meta && !meta.chainAvailable) degradedNotes.push('live chain status unavailable — statuses shown as unknown');
  if (meta && !meta.storageReady) degradedNotes.push('sealing history unavailable — uptime excluded from scores');
  if (meta && !meta.penaltiesReady) degradedNotes.push('penalty history unavailable — penalty events not counted');

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-medium text-[var(--text-primary)]">
              <HeartPulse className="h-6 w-6 text-emerald-500" />
              Validator Health Scorecard
            </h1>
            <p className="mt-1 text-sm text-[var(--text-tertiary)]">
              Public composite health score per validator — sealing uptime, penalty history and
              live status{meta?.epoch != null ? ` · epoch ${meta.epoch}` : ''}.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
              {WINDOW_OPTIONS.map((option) => (
                <button
                  key={option}
                  onClick={() => setDays(option)}
                  className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                    days === option
                      ? 'bg-emerald-500/10 text-emerald-500'
                      : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {option}d
                </button>
              ))}
            </div>
            <button
              onClick={() => load(days)}
              disabled={loading}
              className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1.5 text-sm text-[var(--text-tertiary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Degraded-source banner */}
        {degradedNotes.length > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-500">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Partial data: {degradedNotes.join('; ')}.</span>
          </div>
        )}

        {/* Summary cards */}
        {summary && (
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                <Activity className="h-3.5 w-3.5" /> Average score
              </div>
              <div className="mt-1 text-2xl font-medium text-[var(--text-primary)]">{summary.averageScore}</div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                <ShieldCheck className="h-3.5 w-3.5" /> Healthy (A/B)
              </div>
              <div className="mt-1 text-2xl font-medium text-emerald-500">
                {summary.healthyCount}
                <span className="text-sm font-normal text-[var(--text-tertiary)]"> / {summary.validatorCount}</span>
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                <AlertTriangle className="h-3.5 w-3.5" /> At risk (D/F)
              </div>
              <div className="mt-1 text-2xl font-medium text-red-500">{summary.atRiskCount}</div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                <HeartPulse className="h-3.5 w-3.5" /> Penalized now
              </div>
              <div className="mt-1 text-2xl font-medium text-[var(--text-primary)]">{summary.penalizedCount}</div>
            </div>
          </div>
        )}

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-tertiary)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search address or owner…"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] py-2 pl-9 pr-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
            />
          </div>
          <div className="flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
            {(['all', 'A', 'B', 'C', 'D', 'F'] as const).map((g) => (
              <button
                key={g}
                onClick={() => setGradeFilter(g)}
                className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                  gradeFilter === g
                    ? 'bg-emerald-500/10 text-emerald-500'
                    : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {g === 'all' ? 'All' : g}
              </button>
            ))}
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-left text-xs uppercase tracking-wide text-[var(--text-tertiary)]">
                <th className="px-4 py-3">Rank</th>
                <th className="px-4 py-3">Validator</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Uptime ({days}d)</th>
                <th className="px-4 py-3">Score</th>
                <th className="px-4 py-3">Grade</th>
                <th className="px-4 py-3">Percentile (active set)</th>
              </tr>
            </thead>
            <tbody>
              {loading && entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-[var(--text-tertiary)]">
                    Loading scorecard…
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-red-500">
                    {error}
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-[var(--text-tertiary)]">
                    No validators match the current filters.
                  </td>
                </tr>
              ) : (
                filtered.map((entry) => (
                  <tr
                    key={entry.masternode}
                    className="border-b border-[var(--border-subtle)] last:border-0 hover:bg-[var(--bg-hover)]"
                    title={[
                      entry.components.uptime.detail,
                      entry.components.penalties.detail,
                      entry.components.status.detail,
                    ].join(' · ')}
                  >
                    <td className="px-4 py-3 font-mono text-[var(--text-tertiary)]">#{entry.rank}</td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/masternodes/${entry.masternode}`}
                        className="font-mono text-emerald-500 hover:underline"
                      >
                        {shortAddress(entry.xdcAddress)}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_BADGE[entry.status]}`}>
                        {entry.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-[var(--text-primary)]">
                      {entry.uptimePct === null ? 'n/a' : `${entry.uptimePct}%`}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--border-subtle)]">
                          <div
                            className={`h-full ${GRADE_BAR[entry.grade]}`}
                            style={{ width: `${entry.score}%` }}
                          />
                        </div>
                        <span className="font-mono text-[var(--text-primary)]">{entry.score}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-medium ${GRADE_BADGE[entry.grade]}`}>
                        {entry.grade}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {(
                          [
                            ['Signing', entry.percentiles?.signingRate],
                            ['Seal share', entry.percentiles?.sealShare],
                            ['Score', entry.percentiles?.healthScore],
                          ] as const
                        ).map(([label, pct]) => (
                          <span
                            key={label}
                            title={`${label} percentile vs the active set (higher is better)`}
                            aria-label={`${label} percentile ${pct == null ? 'not available' : `${pct}`}`}
                            className="inline-block rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--text-secondary)]"
                          >
                            {label} {pct == null ? 'n/a' : `P${Math.round(pct)}`}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <p className="text-xs text-[var(--text-tertiary)]">
          Score = 60% sealing uptime + 25% penalty history (−25 per penalty event in the window, 0
          while penalized) + 15% live status. Validators without sealing data are scored on the
          remaining signals only. Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F &lt; 60.
        </p>
      </div>
    </DashboardLayout>
  );
}
