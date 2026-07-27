'use client';

/**
 * Issue #692: Errors inbox + dashboard RUM.
 *
 * Inbox of fingerprinted error groups (POST /api/v1/errors ingest, grouped
 * by lib/error-inbox.ts) with triage actions, plus the real-user-monitoring
 * panel aggregating the web-vitals beacons persisted by /api/v1/rum.
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { EmptyState } from '@/components/ui';
import { formatTimeAgo } from '@/lib/formatters';
import {
  AlertCircle,
  AlertTriangle,
  Info,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Filter,
  X,
  Clock,
  Globe,
  EyeOff,
  RotateCcw,
  Activity,
  Gauge,
} from 'lucide-react';
import { ICON_EMPTY } from '@/lib/design-tokens';

type ErrorLevel = 'fatal' | 'error' | 'warning' | 'info';
type GroupStatus = 'open' | 'resolved' | 'ignored';

interface ErrorGroup {
  id: number;
  fingerprint: string;
  title: string;
  message: string;
  culprit: string | null;
  level: ErrorLevel;
  source: string;
  status: GroupStatus;
  event_count: number;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

interface ErrorEvent {
  id: number;
  level: ErrorLevel;
  message: string;
  stack?: string | null;
  url: string | null;
  release: string | null;
  environment: string | null;
  occurred_at: string;
}

interface RumAggregate {
  page: string;
  metric: string;
  samples: number;
  p50: number;
  p75: number;
  p95: number;
  good: number;
  needs_improvement: number;
  poor: number;
}

const levelConfig: Record<ErrorLevel, { icon: React.ReactNode; color: string; bg: string; border: string }> = {
  fatal: {
    icon: <AlertCircle className="w-4 h-4" />,
    color: 'text-[var(--critical)]',
    bg: 'bg-[var(--critical)]/10',
    border: 'border-[var(--critical)]/20',
  },
  error: {
    icon: <AlertCircle className="w-4 h-4" />,
    color: 'text-[var(--critical)]',
    bg: 'bg-[var(--critical)]/10',
    border: 'border-[var(--critical)]/20',
  },
  warning: {
    icon: <AlertTriangle className="w-4 h-4" />,
    color: 'text-[var(--warning)]',
    bg: 'bg-[var(--warning)]/10',
    border: 'border-[var(--warning)]/20',
  },
  info: {
    icon: <Info className="w-4 h-4" />,
    color: 'text-[var(--accent-blue)]',
    bg: 'bg-[var(--accent-blue)]/10',
    border: 'border-[var(--accent-blue)]/20',
  },
};

function LevelBadge({ level }: { level: ErrorLevel }) {
  const config = levelConfig[level] ?? levelConfig.error;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium ${config.color} ${config.bg} border ${config.border}`}>
      {config.icon}
      {level.toUpperCase()}
    </span>
  );
}

function StatusBadge({ status }: { status: GroupStatus }) {
  if (status === 'open') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--critical)] bg-[var(--critical)]/10 border border-[var(--critical)]/20">
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--critical)] animate-pulse" />
        Open
      </span>
    );
  }
  if (status === 'resolved') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--success)] bg-[var(--success)]/10 border border-[var(--success)]/20">
        <CheckCircle2 className="w-3.5 h-3.5" />
        Resolved
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--text-muted)] bg-[var(--text-muted)]/10 border border-[var(--text-muted)]/20">
      <EyeOff className="w-3.5 h-3.5" />
      Ignored
    </span>
  );
}

/** p75 versus the core-web-vitals "good" thresholds. */
function vitalTone(metric: string, p75: number): string {
  const good =
    (metric === 'LCP' && p75 <= 2500) ||
    (metric === 'INP' && p75 <= 200) ||
    (metric === 'CLS' && p75 <= 0.1) ||
    (metric === 'FCP' && p75 <= 1800) ||
    (metric === 'TTFB' && p75 <= 800) ||
    (metric === 'FID' && p75 <= 100);
  return good ? 'text-[var(--success)]' : 'text-[var(--warning)]';
}

function formatVital(metric: string, value: number): string {
  return metric === 'CLS' ? value.toFixed(3) : `${Math.round(value)}ms`;
}

function RumPanel({ aggregates, tableMissing }: { aggregates: RumAggregate[]; tableMissing: boolean }) {
  // Pivot: one row per page, one column per metric showing p75.
  const pages = [...new Set(aggregates.map((a) => a.page))];
  const metrics = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'];
  const lookup = new Map(aggregates.map((a) => [`${a.page}${a.metric}`, a]));

  return (
    <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
      <div className="flex items-center gap-2 mb-4">
        <Gauge className="w-5 h-5 text-[var(--accent-blue)]" />
        <span className="text-base font-medium text-[var(--text-primary)]">Real User Monitoring (24h, p75)</span>
      </div>

      {tableMissing ? (
        <p className="text-sm text-[var(--text-muted)]">
          RUM storage is not provisioned yet — apply migration 184 (errors inbox) to persist web-vitals beacons.
        </p>
      ) : pages.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">
          No RUM data yet. Web-vitals beacons are collected automatically from dashboard visitors.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--text-muted)] uppercase tracking-wider">
                <th className="pb-2 pr-4">Page</th>
                {metrics.map((m) => (
                  <th key={m} className="pb-2 pr-4">{m}</th>
                ))}
                <th className="pb-2">Samples</th>
              </tr>
            </thead>
            <tbody>
              {pages.map((page) => {
                const samples = metrics.reduce(
                  (acc, m) => Math.max(acc, lookup.get(`${page}${m}`)?.samples ?? 0),
                  0
                );
                return (
                  <tr key={page} className="border-t border-[var(--border-input)]">
                    <td className="py-2 pr-4 font-mono text-xs text-[var(--text-primary)] max-w-[240px] truncate">{page}</td>
                    {metrics.map((m) => {
                      const agg = lookup.get(`${page}${m}`);
                      return (
                        <td key={m} className={`py-2 pr-4 font-mono text-xs ${agg ? vitalTone(m, agg.p75) : 'text-[var(--text-muted)]'}`}>
                          {agg ? formatVital(m, agg.p75) : '—'}
                        </td>
                      );
                    })}
                    <td className="py-2 text-xs text-[var(--text-muted)]">{samples}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function GroupCard({
  group,
  onSetStatus,
  isUpdating,
}: {
  group: ErrorGroup;
  onSetStatus: (fingerprint: string, status: GroupStatus) => void;
  isUpdating: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [events, setEvents] = useState<ErrorEvent[] | null>(null);

  const toggle = async () => {
    const next = !expanded;
    setExpanded(next);
    if (next && events === null) {
      try {
        const res = await fetch(`/api/v1/errors/${group.fingerprint}`, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          setEvents(data.data.events ?? []);
        }
      } catch {
        setEvents([]);
      }
    }
  };

  return (
    <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl overflow-hidden">
      <div
        className="p-3 sm:p-4 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
        onClick={toggle}
      >
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="flex items-start gap-2 sm:gap-3 flex-1 min-w-0">
            <div className="mt-0.5 flex-shrink-0">
              {expanded ? (
                <ChevronDown className="w-5 h-5 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="w-5 h-5 text-[var(--text-muted)]" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <LevelBadge level={group.level} />
                <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs text-[var(--text-muted)]">
                  {group.source}
                </span>
                {group.event_count > 1 && (
                  <span className="px-2 py-0.5 bg-[var(--warning)]/10 text-[var(--warning)] rounded-xl text-xs">
                    {group.event_count}×
                  </span>
                )}
              </div>

              <h3 className="text-sm font-medium text-[var(--text-primary)] mt-2 line-clamp-2">
                {group.title}
              </h3>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-xs text-[var(--text-muted)]">
                {group.culprit && (
                  <span className="font-mono truncate max-w-[280px]">{group.culprit}</span>
                )}
                <span className="flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  {formatTimeAgo(group.last_seen_at)}
                </span>
                <span className="font-mono text-xs text-[var(--text-muted)]/70">
                  {group.fingerprint.slice(0, 12)}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 ml-7 sm:ml-0">
            <StatusBadge status={group.status} />
            {group.status === 'open' && (
              <>
                <button
                  onClick={(e) => { e.stopPropagation(); onSetStatus(group.fingerprint, 'resolved'); }}
                  disabled={isUpdating}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50 min-h-[44px] sm:min-h-0"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Resolve</span>
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); onSetStatus(group.fingerprint, 'ignored'); }}
                  disabled={isUpdating}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-muted)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50 min-h-[44px] sm:min-h-0"
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Ignore</span>
                </button>
              </>
            )}
            {group.status !== 'open' && (
              <button
                onClick={(e) => { e.stopPropagation(); onSetStatus(group.fingerprint, 'open'); }}
                disabled={isUpdating}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-primary)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50 min-h-[44px] sm:min-h-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Reopen</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {expanded && (
        <div className="px-4 pb-4 border-t border-[var(--border-input)]">
          <div className="pt-4 space-y-3">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs text-[var(--text-muted)]">Events</div>
                <div className="text-sm font-mono text-[var(--text-primary)]">{group.event_count}</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs text-[var(--text-muted)]">First Seen</div>
                <div className="text-sm text-[var(--text-primary)]">{formatTimeAgo(group.first_seen_at)}</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs text-[var(--text-muted)]">Last Seen</div>
                <div className="text-sm text-[var(--text-primary)]">{formatTimeAgo(group.last_seen_at)}</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs text-[var(--text-muted)]">Fingerprint</div>
                <div className="text-xs font-mono text-[var(--text-primary)] truncate">{group.fingerprint}</div>
              </div>
            </div>

            {events === null ? (
              <p className="text-xs text-[var(--text-muted)]">Loading events…</p>
            ) : events.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No events stored for this group.</p>
            ) : (
              <div className="space-y-2">
                {events.map((event) => (
                  <div key={event.id} className="bg-black/30 rounded-xl p-3">
                    <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] mb-1">
                      <span>{formatTimeAgo(event.occurred_at)}</span>
                      {event.url && (
                        <span className="flex items-center gap-1 truncate">
                          <Globe className="w-3 h-3" />
                          {event.url}
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-mono text-[var(--critical)] whitespace-pre-wrap break-all">
                      {event.message}
                    </div>
                    {event.stack && (
                      <pre className="mt-2 text-xs font-mono text-[var(--text-muted)] whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
                        {event.stack}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function ErrorsPage() {
  const [groups, setGroups] = useState<ErrorGroup[]>([]);
  const [total, setTotal] = useState(0);
  const [tableMissing, setTableMissing] = useState(false);
  const [rum, setRum] = useState<RumAggregate[]>([]);
  const [rumMissing, setRumMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<GroupStatus | 'all'>('open');
  const [levelFilter, setLevelFilter] = useState<ErrorLevel | 'all'>('all');
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  const fetchGroups = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      params.append('status', statusFilter);
      if (levelFilter !== 'all') params.append('level', levelFilter);
      params.append('limit', '100');

      const res = await fetch(`/api/v1/errors?${params}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setGroups(data.data ?? []);
        setTotal(data.total ?? 0);
        setTableMissing(Boolean(data.table_missing));
      }
    } catch (err) {
      console.error('Failed to fetch error groups:', err);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, levelFilter]);

  const fetchRum = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/rum?hours=24', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setRum(data.data ?? []);
        setRumMissing(Boolean(data.table_missing));
      }
    } catch {
      // RUM panel is non-critical
    }
  }, []);

  useEffect(() => {
    fetchGroups();
    const interval = setInterval(fetchGroups, 30000);
    return () => clearInterval(interval);
  }, [fetchGroups]);

  useEffect(() => {
    fetchRum();
  }, [fetchRum]);

  const handleSetStatus = async (fingerprint: string, status: GroupStatus) => {
    setUpdatingId(fingerprint);
    try {
      const res = await fetch(`/api/v1/errors/${fingerprint}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (res.ok) {
        setToast({ message: `Group marked ${status}`, type: 'success' });
        fetchGroups();
      } else {
        const err = await res.json().catch(() => ({}));
        setToast({ message: err.error || 'Failed to update group', type: 'error' });
      }
    } catch {
      setToast({ message: 'Failed to update group', type: 'error' });
    } finally {
      setUpdatingId(null);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Errors Inbox</h1>
            <p className="text-[var(--text-muted)] mt-1">Fingerprinted error grouping and real user monitoring</p>
          </div>
          <button
            onClick={() => { fetchGroups(); fetchRum(); }}
            disabled={loading}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {/* RUM panel */}
        <RumPanel aggregates={rum} tableMissing={rumMissing} />

        {/* Stats */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
            <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Groups ({statusFilter})</div>
            <div className="text-2xl font-medium text-[var(--text-primary)] mt-1">{total}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--critical)]/20 rounded-xl p-4">
            <div className="text-xs text-[var(--critical)] uppercase tracking-wider">Fatal + Error</div>
            <div className="text-2xl font-medium text-[var(--critical)] mt-1">
              {groups.filter((g) => g.level === 'fatal' || g.level === 'error').length}
            </div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
            <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Total Events</div>
            <div className="text-2xl font-medium text-[var(--text-primary)] mt-1">
              {groups.reduce((acc, g) => acc + g.event_count, 0)}
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-3">
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
            <div className="flex items-center gap-2">
              <Filter className="w-4 h-4 text-[var(--text-muted)]" />
              <span className="text-sm text-[var(--text-muted)]">Filters:</span>
            </div>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as GroupStatus | 'all')}
              className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
            >
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
              <option value="ignored">Ignored</option>
              <option value="all">All Status</option>
            </select>

            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as ErrorLevel | 'all')}
              className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
            >
              <option value="all">All Levels</option>
              <option value="fatal">Fatal</option>
              <option value="error">Error</option>
              <option value="warning">Warning</option>
              <option value="info">Info</option>
            </select>

            {(statusFilter !== 'open' || levelFilter !== 'all') && (
              <button
                onClick={() => { setStatusFilter('open'); setLevelFilter('all'); }}
                className="flex items-center gap-1 px-2 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
              >
                <X className="w-3 h-3" />
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Groups list */}
        <div className="space-y-3">
          {tableMissing ? (
            <EmptyState
              icon={<AlertTriangle className={`${ICON_EMPTY} text-[var(--warning)]`} />}
              title="Errors inbox storage not provisioned"
              description="Apply migration 184 (errors inbox) to enable fingerprinted error grouping."
            />
          ) : loading && groups.length === 0 ? (
            <div className="text-center py-12">
              <RefreshCw className={`${ICON_EMPTY} mx-auto mb-4 text-[var(--text-muted)] animate-spin`} />
              <p className="text-[var(--text-muted)]">Loading errors...</p>
            </div>
          ) : groups.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className={`${ICON_EMPTY} text-[var(--success)]`} />}
              title={statusFilter === 'open' ? 'Inbox zero!' : 'No error groups match the current filters'}
              description={
                statusFilter === 'open'
                  ? 'No open error groups. New errors from the dashboard and agents are grouped here automatically.'
                  : 'Try clearing your filters or switching to a different status view.'
              }
              action={
                statusFilter !== 'open' || levelFilter !== 'all'
                  ? { label: 'Clear filters', onClick: () => { setStatusFilter('open'); setLevelFilter('all'); } }
                  : undefined
              }
            />
          ) : (
            groups.map((group) => (
              <GroupCard
                key={group.fingerprint}
                group={group}
                onSetStatus={handleSetStatus}
                isUpdating={updatingId === group.fingerprint}
              />
            ))
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className={`fixed bottom-6 right-6 px-4 py-3 rounded-xl shadow-lg flex items-center gap-3 z-50 ${
          toast.type === 'success' ? 'bg-[var(--success)]/10 border border-[var(--success)]/30 text-[var(--success)]' : 'bg-[var(--critical)]/10 border border-[var(--critical)]/30 text-[var(--critical)]'
        }`}>
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5" />
          ) : (
            <AlertCircle className="w-5 h-5" />
          )}
          <span>{toast.message}</span>
          <button onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </DashboardLayout>
  );
}
