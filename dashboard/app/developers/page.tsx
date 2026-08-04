'use client';

import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { Activity, RefreshCw, AlertTriangle, KeyRound, Gauge } from 'lucide-react';

/**
 * /developers — API per-key usage metering (issue #670).
 *
 * Three panels driven by GET /api/v1/developer/usage:
 *   1. Monthly quota status — keys at/above the warning ratio of
 *      API_USAGE_MONTHLY_QUOTA over the trailing 30 days.
 *   2. Per-key usage — requests, error rate, latency percentiles, top
 *      endpoints for the selected window.
 *   3. Per-endpoint breakdown across all keys.
 */

interface KeyUsageRow {
  keyLabel: string;
  requests: number;
  errors: number;
  errorRate: number;
  share: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  lastSeenAt: string | null;
  topEndpoints: { endpoint: string; requests: number }[];
}

interface EndpointUsageRow {
  endpoint: string;
  requests: number;
  errors: number;
  errorRate: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
}

interface QuotaStatus {
  severity: 'ok' | 'warning' | 'critical';
  monthlyQuota: number;
  warningRatio: number;
  criticalRatio: number;
  keys: {
    keyLabel: string;
    requests: number;
    quota: number;
    ratio: number;
    severity: 'ok' | 'warning' | 'critical';
  }[];
}

interface UsageResponse {
  success: boolean;
  data?: {
    window: string;
    storageReady: boolean;
    // #883: distinct from `storageReady` — the table can exist (migration
    // applied) yet have never been written to, because the ingest handler
    // has no caller yet (see #887 item 1). See
    // app/api/v1/developer/usage/route.ts.
    measured: boolean;
    unmeasuredReason?: string;
    keys: KeyUsageRow[];
    endpoints: EndpointUsageRow[];
    quota: QuotaStatus;
    timestamp: string;
  };
  error?: string;
}

const WINDOWS = ['1h', '24h', '7d', '30d'] as const;

const SEVERITY_BADGE: Record<string, string> = {
  ok: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
  warning: 'border-amber-500/40 bg-amber-500/10 text-amber-500',
  critical: 'border-red-500/40 bg-red-500/10 text-red-500',
};

function fmtMs(n: number | null): string {
  if (n === null) return '—';
  return `${Math.round(n)} ms`;
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export default function DevelopersPage() {
  const [window, setWindow] = useState<(typeof WINDOWS)[number]>('24h');
  const [keys, setKeys] = useState<KeyUsageRow[]>([]);
  const [endpoints, setEndpoints] = useState<EndpointUsageRow[]>([]);
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const [storageReady, setStorageReady] = useState(true);
  const [measured, setMeasured] = useState(true);
  const [unmeasuredReason, setUnmeasuredReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/developer/usage?window=${window}`, { cache: 'no-store' });
      const body: UsageResponse = await res.json();
      if (!res.ok || !body.success || !body.data) {
        throw new Error(body.error ?? `Usage request failed (${res.status})`);
      }
      setStorageReady(body.data.storageReady);
      setMeasured(body.data.measured);
      setUnmeasuredReason(body.data.unmeasuredReason ?? null);
      setKeys(body.data.keys);
      setEndpoints(body.data.endpoints);
      setQuota(body.data.quota);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [window]);

  useEffect(() => {
    load();
    const interval = setInterval(load, 30000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <header className="flex items-center gap-3">
          <KeyRound className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div className="flex-1">
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">API Usage</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              Per-key API usage metering and monthly quota status
            </p>
          </div>
          <div className="flex items-center gap-1" role="group" aria-label="Window">
            {WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setWindow(w)}
                className={`rounded-md border px-2 py-1 text-xs ${
                  window === w
                    ? 'border-[var(--accent-blue)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {w}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </header>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-500"
          >
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {error}
          </div>
        )}

        {!storageReady && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
            Usage metering storage is not initialised yet — apply migration 202 (npm run db:migrate).
          </div>
        )}

        {/* #883: storage can be ready (table exists) while still unmeasured
            (nothing has ever been ingested) — distinct from the
            storageReady banner above, and distinct from the quota badge
            below, which must not present a bare "ok" severity computed
            from zero measured events. */}
        {storageReady && !measured && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
            Not measured — {unmeasuredReason || 'no usage has ever been ingested into skynet.api_usage_events.'}
          </div>
        )}

        {quota && (
          <section aria-label="Monthly quota status">
            <div className="flex items-center gap-2 rounded-nav border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <Gauge className="h-5 w-5 text-[var(--text-tertiary)]" aria-hidden="true" />
              {measured ? (
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${SEVERITY_BADGE[quota.severity] ?? SEVERITY_BADGE.ok}`}
                >
                  {quota.severity}
                </span>
              ) : (
                <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-tertiary)]">
                  not measured
                </span>
              )}
              <span className="text-sm text-[var(--text-secondary)]">
                Monthly quota {quota.monthlyQuota.toLocaleString()} requests / key (trailing 30 days)
              </span>
              {measured && quota.keys.length > 0 && (
                <span className="text-xs text-[var(--text-tertiary)]">
                  {quota.keys
                    .map((k) => `${k.keyLabel} at ${fmtPct(k.ratio)}`)
                    .join(' · ')}
                </span>
              )}
            </div>
          </section>
        )}

        <section aria-label="Per-key usage">
          <h2 className="mb-2 text-sm font-medium text-[var(--text-primary)]">Usage by key</h2>
          {keys.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">
              No metered usage in this window — events are ingested via POST /api/v1/developer/usage
              (see docs/API-USAGE-METERING.md).
            </p>
          ) : (
            <div className="overflow-x-auto rounded-nav border border-[var(--border-subtle)]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-card)] text-[var(--text-tertiary)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Key</th>
                    <th className="px-3 py-2 text-right font-medium">Requests</th>
                    <th className="px-3 py-2 text-right font-medium">Share</th>
                    <th className="px-3 py-2 text-right font-medium">Error rate</th>
                    <th className="px-3 py-2 text-right font-medium">p50</th>
                    <th className="px-3 py-2 text-right font-medium">p95</th>
                    <th className="px-3 py-2 font-medium">Top endpoints</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k.keyLabel} className="border-t border-[var(--border-subtle)]">
                      <td className="px-3 py-2 font-mono text-[var(--text-primary)]">{k.keyLabel}</td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {k.requests.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtPct(k.share)}
                      </td>
                      <td
                        className={`px-3 py-2 text-right font-mono ${
                          k.errorRate > 0.05 ? 'text-red-500' : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        {fmtPct(k.errorRate)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtMs(k.p50LatencyMs)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtMs(k.p95LatencyMs)}
                      </td>
                      <td className="px-3 py-2 font-mono text-[var(--text-tertiary)]">
                        {k.topEndpoints.map((e) => `${e.endpoint} (${e.requests})`).join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section aria-label="Per-endpoint usage">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
            <Activity className="h-4 w-4" aria-hidden="true" />
            Endpoints
          </h2>
          {endpoints.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">No endpoint data in this window.</p>
          ) : (
            <div className="overflow-x-auto rounded-nav border border-[var(--border-subtle)]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-card)] text-[var(--text-tertiary)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Endpoint</th>
                    <th className="px-3 py-2 text-right font-medium">Requests</th>
                    <th className="px-3 py-2 text-right font-medium">Error rate</th>
                    <th className="px-3 py-2 text-right font-medium">p50</th>
                    <th className="px-3 py-2 text-right font-medium">p95</th>
                  </tr>
                </thead>
                <tbody>
                  {endpoints.map((e) => (
                    <tr key={e.endpoint} className="border-t border-[var(--border-subtle)]">
                      <td className="px-3 py-2 font-mono text-[var(--text-primary)]">{e.endpoint}</td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {e.requests.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtPct(e.errorRate)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtMs(e.p50LatencyMs)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[var(--text-secondary)]">
                        {fmtMs(e.p95LatencyMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </DashboardLayout>
  );
}
