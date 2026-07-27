'use client';

import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  ScrollText, RefreshCw, Search, AlertTriangle, ChevronDown, Server,
} from 'lucide-react';

/**
 * /fleet/logs — centralized fleet log search (issue #700).
 *
 * Searches the log lines shipped by node agents (POST /api/v1/logs/ingest,
 * stored in skynet.node_logs) across the whole fleet via
 * GET /api/v1/fleet/logs. "Load more" pages backwards in time with the
 * keyset cursor returned as nextBefore.
 */

interface FleetLogRow {
  id: string;
  nodeId: string;
  nodeName: string | null;
  level: 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
  line: string;
  source: string | null;
  loggedAt: string | null;
  collectedAt: string;
}

interface SearchResponse {
  success: boolean;
  data?: {
    available: boolean;
    count: number;
    nextBefore: string | null;
    logs: FleetLogRow[];
  };
  error?: string;
}

const LEVELS = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR'] as const;

const LEVEL_BADGE: Record<string, string> = {
  ERROR: 'border-red-500/40 bg-red-500/10 text-red-500',
  WARN: 'border-amber-500/40 bg-amber-500/10 text-amber-500',
  INFO: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
  DEBUG: 'border-slate-400/40 bg-slate-400/10 text-slate-400',
  TRACE: 'border-slate-400/40 bg-slate-400/10 text-slate-400',
};

export default function FleetLogsPage() {
  const [q, setQ] = useState('');
  const [level, setLevel] = useState('');
  const [logs, setLogs] = useState<FleetLogRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = useCallback(
    async (cursor: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        if (q) params.set('q', q);
        if (level) params.set('level', level);
        if (cursor) params.set('before', cursor);
        const res = await fetch(`/api/v1/fleet/logs?${params.toString()}`, { cache: 'no-store' });
        const body: SearchResponse = await res.json();
        if (!res.ok || !body.success || !body.data) {
          throw new Error(body.error ?? `Search failed (${res.status})`);
        }
        setAvailable(body.data.available);
        setLogs((prev) => (cursor ? [...prev, ...body.data!.logs] : body.data!.logs));
        setNextBefore(body.data.nextBefore);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [q, level]
  );

  useEffect(() => {
    // Initial load only — subsequent searches are explicit (button/Enter).
    search(null);
  }, [search]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <header className="flex items-center gap-3">
          <ScrollText className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Fleet Logs</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              Centralized search across log lines shipped by every node agent
            </p>
          </div>
        </header>

        {!available && (
          <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-5 py-4 text-sm text-amber-500">
            Log storage is not initialized yet — apply migrations 126 and 182, then enable log
            shipping on the agents (--log-file).
          </p>
        )}

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            search(null);
          }}
        >
          <div className="relative flex-1 min-w-[240px]">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-tertiary)]" aria-hidden="true" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search log lines… (e.g. invalid ancestor)"
              className="w-full rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] py-2 pl-9 pr-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
            />
          </div>
          <select
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] px-3 py-2 text-sm text-[var(--text-primary)]"
            aria-label="Filter by level"
          >
            <option value="">All levels</option>
            {LEVELS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-3 py-2 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Search
          </button>
        </form>

        {error && (
          <p className="rounded-xl border border-red-500/40 bg-red-500/10 px-5 py-4 text-sm text-red-500 inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {error}
          </p>
        )}

        <div className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] divide-y divide-[var(--border-card)]">
          {logs.length === 0 && !loading && (
            <p className="px-5 py-8 text-sm text-[var(--text-tertiary)] text-center">
              No log lines found. Enable log shipping on a node with the agent&apos;s --log-file flag.
            </p>
          )}
          {logs.map((row) => (
            <div key={row.id} className="px-5 py-3 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${LEVEL_BADGE[row.level] ?? LEVEL_BADGE.INFO}`}
                >
                  {row.level}
                </span>
                <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                  <Server className="h-3 w-3" aria-hidden="true" />
                  {row.nodeName ?? row.nodeId}
                </span>
                {row.source && (
                  <span className="text-[var(--text-tertiary)]">{row.source}</span>
                )}
                <span className="text-[var(--text-tertiary)]">
                  {new Date(row.loggedAt ?? row.collectedAt).toISOString()}
                </span>
              </div>
              <p className="font-mono text-xs text-[var(--text-primary)] break-all">{row.line}</p>
            </div>
          ))}
        </div>

        {nextBefore && (
          <div className="flex justify-center">
            <button
              type="button"
              disabled={loading}
              onClick={() => search(nextBefore)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-4 py-2 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
              Load older entries
            </button>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
