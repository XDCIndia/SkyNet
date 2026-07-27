'use client';

import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Activity, RefreshCw, AlertTriangle, ChevronDown, ChevronUp, Server,
} from 'lucide-react';

/**
 * /network/ingest — ingestion-pipeline observability (issue #685).
 *
 * Two panels:
 *   1. Trace waterfall — recent ingest traces (GET /api/v1/ingest/traces)
 *      with per-stage spans (parse → validate → db_persist → ws_broadcast)
 *      and a per-stage latency summary.
 *   2. Data-quality audit — findings from the ingest audit (silent nodes,
 *      metric gaps, out-of-order arrival, cardinality growth) via
 *      GET /api/v1/ingest/audit.
 */

interface IngestSpan {
  stage: string;
  startOffsetMs: number;
  durationMs: number;
  ok: boolean;
  detail?: string;
}

interface IngestTraceRow {
  id: number;
  traceId: string;
  event: string;
  nodeName: string | null;
  chainId: number | null;
  startedAt: string;
  durationMs: number;
  ok: boolean;
  error: string | null;
  spans: IngestSpan[];
}

interface StageStat {
  stage: string;
  count: number;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
}

interface AuditFindingRow {
  id: number;
  kind: string;
  severity: 'info' | 'warning' | 'critical';
  nodeId: string | null;
  nodeName: string | null;
  title: string;
  detail: string | null;
  detectedAt: string;
}

interface TracesResponse {
  success: boolean;
  data?: { available: boolean; count: number; traces: IngestTraceRow[]; stageStats: StageStat[] };
  error?: string;
}

interface AuditResponse {
  success: boolean;
  data?: {
    available: boolean;
    count: number;
    findings: AuditFindingRow[];
    activeAlerts: number;
  };
  error?: string;
}

const STAGE_COLORS: Record<string, string> = {
  receive: 'bg-slate-400',
  parse: 'bg-sky-500',
  validate: 'bg-violet-500',
  db_persist: 'bg-emerald-500',
  ws_broadcast: 'bg-amber-500',
};

const SEVERITY_BADGE: Record<string, string> = {
  critical: 'border-red-500/40 bg-red-500/10 text-red-500',
  warning: 'border-amber-500/40 bg-amber-500/10 text-amber-500',
  info: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
};

const KIND_LABEL: Record<string, string> = {
  silent_node: 'Silent node',
  metric_gap: 'Metric gap',
  out_of_order: 'Out of order',
  cardinality: 'Cardinality',
};

function fmtMs(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1) return `${Math.round(ms * 100) / 100}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function Waterfall({ trace }: { trace: IngestTraceRow }) {
  const total = Math.max(trace.durationMs, 1);
  return (
    <div className="mt-2 space-y-1" role="list" aria-label="Trace waterfall">
      {trace.spans.map((span, i) => {
        const left = Math.min(100, (span.startOffsetMs / total) * 100);
        const width = Math.max(0.5, (span.durationMs / total) * 100);
        return (
          <div key={i} className="flex items-center gap-2 text-xs" role="listitem">
            <span className="w-28 flex-shrink-0 font-mono text-[var(--text-secondary)]">
              {span.stage}
            </span>
            <div className="relative h-4 flex-1 rounded bg-[var(--bg-hover)]">
              <div
                className={`absolute h-full rounded ${span.ok ? STAGE_COLORS[span.stage] ?? 'bg-slate-400' : 'bg-red-500'}`}
                style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
                title={span.detail ?? span.stage}
              />
            </div>
            <span className="w-16 flex-shrink-0 text-right font-mono text-[var(--text-tertiary)]">
              {fmtMs(span.durationMs)}
            </span>
          </div>
        );
      })}
      {trace.spans.length === 0 && (
        <p className="text-xs text-[var(--text-tertiary)]">No spans recorded for this trace.</p>
      )}
    </div>
  );
}

export default function IngestObservabilityPage() {
  const [traces, setTraces] = useState<IngestTraceRow[]>([]);
  const [stageStats, setStageStats] = useState<StageStat[]>([]);
  const [tracesAvailable, setTracesAvailable] = useState(true);
  const [findings, setFindings] = useState<AuditFindingRow[]>([]);
  const [activeAlerts, setActiveAlerts] = useState(0);
  const [auditAvailable, setAuditAvailable] = useState(true);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [tracesRes, auditRes] = await Promise.all([
        fetch('/api/v1/ingest/traces?limit=50', { cache: 'no-store' }),
        fetch('/api/v1/ingest/audit?hours=24&limit=50', { cache: 'no-store' }),
      ]);
      const tracesBody: TracesResponse = await tracesRes.json();
      if (!tracesRes.ok || !tracesBody.success || !tracesBody.data) {
        throw new Error(tracesBody.error ?? `Traces request failed (${tracesRes.status})`);
      }
      setTracesAvailable(tracesBody.data.available);
      setTraces(tracesBody.data.traces);
      setStageStats(tracesBody.data.stageStats);

      const auditBody: AuditResponse = await auditRes.json();
      if (auditRes.ok && auditBody.success && auditBody.data) {
        setAuditAvailable(auditBody.data.available);
        setFindings(auditBody.data.findings);
        setActiveAlerts(auditBody.data.activeAlerts);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const interval = setInterval(load, 30000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <header className="flex items-center gap-3">
          <Activity className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div className="flex-1">
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Ingest Pipeline</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              Latency tracing of the ethstats ingest path + metric-ingest data-quality audit
            </p>
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-card)] px-3 py-2 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </header>

        {(!tracesAvailable || !auditAvailable) && (
          <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-5 py-4 text-sm text-amber-500">
            Ingest observability storage is not initialized yet — apply migration 190
            (190_ingest_observability.up.sql) and restart the ethstats ingest server.
          </p>
        )}

        {error && (
          <p className="rounded-xl border border-red-500/40 bg-red-500/10 px-5 py-4 text-sm text-red-500 inline-flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {error}
          </p>
        )}

        {/* Stage latency summary */}
        {stageStats.length > 0 && (
          <section aria-label="Stage latency summary">
            <h2 className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
              Stage latency (returned traces)
            </h2>
            <div className="overflow-x-auto rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)]">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[var(--border-card)] text-left text-xs text-[var(--text-tertiary)]">
                    <th className="px-4 py-2 font-medium">Stage</th>
                    <th className="px-4 py-2 font-medium">Spans</th>
                    <th className="px-4 py-2 font-medium">Avg</th>
                    <th className="px-4 py-2 font-medium">p50</th>
                    <th className="px-4 py-2 font-medium">p95</th>
                    <th className="px-4 py-2 font-medium">p99</th>
                    <th className="px-4 py-2 font-medium">Max</th>
                  </tr>
                </thead>
                <tbody>
                  {stageStats.map((s) => (
                    <tr key={s.stage} className="border-b border-[var(--border-card)] last:border-0">
                      <td className="px-4 py-2 font-mono text-xs text-[var(--text-primary)]">
                        <span className={`mr-2 inline-block h-2 w-2 rounded-full ${STAGE_COLORS[s.stage] ?? 'bg-slate-400'}`} aria-hidden="true" />
                        {s.stage}
                      </td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{s.count}</td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{fmtMs(s.avgMs)}</td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{fmtMs(s.p50Ms)}</td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{fmtMs(s.p95Ms)}</td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{fmtMs(s.p99Ms)}</td>
                      <td className="px-4 py-2 text-[var(--text-secondary)]">{fmtMs(s.maxMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Recent traces */}
        <section aria-label="Recent ingest traces">
          <h2 className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
            Recent traces (sampled, slow and error traces)
          </h2>
          <div className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] divide-y divide-[var(--border-card)]">
            {traces.length === 0 && !loading && (
              <p className="px-5 py-8 text-sm text-[var(--text-tertiary)] text-center">
                No traces yet. Traces are persisted for slow or failed ingests plus a sample of
                ordinary ones (INGEST_TRACE_SAMPLE_RATE).
              </p>
            )}
            {traces.map((trace) => (
              <div key={trace.id} className="px-5 py-3">
                <button
                  type="button"
                  onClick={() => setExpanded(expanded === trace.id ? null : trace.id)}
                  className="flex w-full flex-wrap items-center gap-2 text-left text-xs"
                  aria-expanded={expanded === trace.id}
                >
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${
                      trace.ok
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                        : 'border-red-500/40 bg-red-500/10 text-red-500'
                    }`}
                  >
                    {trace.ok ? 'ok' : 'error'}
                  </span>
                  <span className="font-mono text-[var(--text-primary)]">{trace.event}</span>
                  <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                    <Server className="h-3 w-3" aria-hidden="true" />
                    {trace.nodeName ?? '(unknown)'}
                  </span>
                  <span className="font-mono text-[var(--text-tertiary)]">
                    {fmtMs(trace.durationMs)}
                  </span>
                  <span className="text-[var(--text-tertiary)]">
                    {new Date(trace.startedAt).toISOString()}
                  </span>
                  {trace.error && (
                    <span className="text-red-500">{trace.error}</span>
                  )}
                  <span className="ml-auto text-[var(--text-tertiary)]">
                    {expanded === trace.id ? (
                      <ChevronUp className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                    )}
                  </span>
                </button>
                {expanded === trace.id && <Waterfall trace={trace} />}
              </div>
            ))}
          </div>
        </section>

        {/* Data-quality audit */}
        <section aria-label="Metric-ingest data-quality audit">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
            Data-quality findings (last 24h)
            {activeAlerts > 0 && (
              <span className="rounded-full bg-[var(--critical)]/20 px-2 py-0.5 text-xs font-medium text-[var(--critical)]">
                {activeAlerts} active alert{activeAlerts === 1 ? '' : 's'}
              </span>
            )}
          </h2>
          <div className="rounded-xl border border-[var(--border-card)] bg-[var(--bg-card)] divide-y divide-[var(--border-card)]">
            {findings.length === 0 && !loading && (
              <p className="px-5 py-8 text-sm text-[var(--text-tertiary)] text-center">
                No findings — the ingest pipeline looks healthy.
              </p>
            )}
            {findings.map((finding) => (
              <div key={finding.id} className="px-5 py-3 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${SEVERITY_BADGE[finding.severity] ?? SEVERITY_BADGE.info}`}
                  >
                    {finding.severity}
                  </span>
                  <span className="font-medium text-[var(--text-primary)]">
                    {KIND_LABEL[finding.kind] ?? finding.kind}
                  </span>
                  {finding.nodeName && (
                    <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                      <Server className="h-3 w-3" aria-hidden="true" />
                      {finding.nodeName}
                    </span>
                  )}
                  <span className="text-[var(--text-tertiary)]">
                    {new Date(finding.detectedAt).toISOString()}
                  </span>
                </div>
                {finding.detail && (
                  <p className="text-xs text-[var(--text-secondary)]">{finding.detail}</p>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </DashboardLayout>
  );
}
