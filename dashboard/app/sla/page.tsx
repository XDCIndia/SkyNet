'use client';

/**
 * SLA & Compliance Reporting Suite — Issue #435
 *
 * Operators define custom SLAs (metric + threshold + target attainment over
 * a rolling window), see live breach status, and export white-label
 * CSV/PDF compliance reports per SLA or consolidated for the fleet.
 * Writes (create/update/delete) use the admin token (#184 pattern).
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  FileText, Plus, RefreshCw, Trash2, AlertTriangle, CheckCircle,
  ChevronDown, ChevronRight, Download, MinusCircle,
} from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// ─── Types ────────────────────────────────────────────────────────────────────

interface SlaEvaluation {
  slaId: number;
  windowStart: string;
  windowEnd: string;
  attainedPercent: number;
  sampleCount: number;
  passingCount: number;
  breached: boolean;
}

interface SlaDefinition {
  id: number;
  name: string;
  description: string | null;
  nodeId: string | null;
  metric: string;
  comparator: 'gte' | 'lte';
  threshold: number;
  targetPercent: number;
  windowSeconds: number;
  reportSchedule: 'none' | 'daily' | 'weekly' | 'monthly';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  evaluation: SlaEvaluation | null;
}

interface SlaBreach {
  id: number;
  windowStart: string;
  windowEnd: string;
  targetPercent: number;
  attainedPercent: number;
  sampleCount: number;
  passingCount: number;
  status: 'open' | 'resolved';
  detectedAt: string;
  resolvedAt: string | null;
}

interface StoredReport {
  id: number;
  schedule: string;
  periodStart: string;
  periodEnd: string;
  attainedPercent: number | null;
  breachCount: number;
  generatedAt: string;
}

interface SlaDetail {
  sla: SlaDefinition;
  breaches: SlaBreach[];
  breachTotal: number;
  reports: StoredReport[];
}

const METRIC_OPTIONS = [
  { value: 'availability', label: 'Availability (telemetry presence)' },
  { value: 'sync_percent', label: 'Sync percent' },
  { value: 'rpc_latency_ms', label: 'RPC latency (ms)' },
  { value: 'peer_count', label: 'Peer count' },
] as const;

const WINDOW_OPTIONS = [
  { value: 3600, label: '1 hour' },
  { value: 86400, label: '24 hours' },
  { value: 604800, label: '7 days' },
  { value: 2592000, label: '30 days' },
] as const;

function formatWindow(seconds: number): string {
  if (seconds % 604800 === 0) return `${seconds / 604800}w`;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${seconds}s`;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function SlaPage() {
  const [slas, setSlas] = useState<SlaDefinition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<SlaDetail | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [metric, setMetric] = useState<string>('availability');
  const [comparator, setComparator] = useState<'gte' | 'lte'>('gte');
  const [threshold, setThreshold] = useState('0');
  const [targetPercent, setTargetPercent] = useState('99.9');
  const [windowSeconds, setWindowSeconds] = useState('86400');
  const [reportSchedule, setReportSchedule] = useState('none');
  const [nodeId, setNodeId] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const fetchSlas = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/sla', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSlas(data.data?.slas ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load SLA definitions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSlas();
    const interval = setInterval(fetchSlas, 60000);
    return () => clearInterval(interval);
  }, [fetchSlas]);

  const fetchDetail = useCallback(async (id: number) => {
    try {
      const res = await fetch(`/api/v1/sla/${id}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setDetail(data.data);
    } catch {
      setDetail(null);
    }
  }, []);

  const toggleExpand = (id: number) => {
    if (expandedId === id) {
      setExpandedId(null);
      setDetail(null);
    } else {
      setExpandedId(id);
      fetchDetail(id);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setNotice(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/sla', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          metric,
          comparator,
          threshold: Number(threshold),
          targetPercent: Number(targetPercent),
          windowSeconds: Number(windowSeconds),
          reportSchedule,
          nodeId: nodeId.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setNotice(`SLA "${data.data.sla.name}" created.`);
      setShowForm(false);
      setName('');
      await fetchSlas();
    } catch (err) {
      setNotice(
        err instanceof MissingAdminTokenError
          ? 'Set your admin token below to create SLAs.'
          : `Create failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleEnabled = async (sla: SlaDefinition) => {
    setNotice(null);
    try {
      const res = await fetchWithAdminAuth(`/api/v1/sla/${sla.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !sla.enabled }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      await fetchSlas();
    } catch (err) {
      setNotice(
        err instanceof MissingAdminTokenError
          ? 'Set your admin token below to modify SLAs.'
          : `Update failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const handleDelete = async (sla: SlaDefinition) => {
    if (!window.confirm(`Delete SLA "${sla.name}"? Its breach history and reports are deleted too.`)) return;
    setNotice(null);
    try {
      const res = await fetchWithAdminAuth(`/api/v1/sla/${sla.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      if (expandedId === sla.id) {
        setExpandedId(null);
        setDetail(null);
      }
      setNotice(`SLA "${sla.name}" deleted.`);
      await fetchSlas();
    } catch (err) {
      setNotice(
        err instanceof MissingAdminTokenError
          ? 'Set your admin token below to delete SLAs.'
          : `Delete failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-2">
              <FileText className="w-6 h-6 text-[var(--accent-blue)]" />
              SLA &amp; Compliance
            </h1>
            <p className="text-sm text-[var(--text-tertiary)] mt-1">
              Custom SLA definitions, breach detection, and white-label compliance reports.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={fetchSlas}
              className="flex items-center gap-1.5 px-3 py-2 text-sm rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <RefreshCw className="w-4 h-4" /> Refresh
            </button>
            <button
              onClick={() => setShowForm(!showForm)}
              className="flex items-center gap-1.5 px-3 py-2 text-sm rounded-xl bg-[var(--accent-blue)] text-white hover:opacity-90"
            >
              <Plus className="w-4 h-4" /> New SLA
            </button>
          </div>
        </div>

        {/* Fleet export */}
        <div className={`${ICON_CARD} flex items-center justify-between flex-wrap gap-3`}>
          <div>
            <h2 className="text-sm font-medium text-[var(--text-primary)]">Consolidated fleet report</h2>
            <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
              Every enabled SLA over the trailing 30 days, white-labeled via SLA_REPORT_* env vars.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <a
              href="/api/v1/sla/report?format=csv"
              className="flex items-center gap-1.5 px-3 py-2 text-sm rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <Download className="w-4 h-4" /> CSV
            </a>
            <a
              href="/api/v1/sla/report?format=pdf"
              className="flex items-center gap-1.5 px-3 py-2 text-sm rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <Download className="w-4 h-4" /> PDF
            </a>
          </div>
        </div>

        {notice && (
          <div className="px-4 py-3 rounded-xl border border-[var(--accent-blue)]/30 bg-[var(--bg-active)] text-sm text-[var(--text-primary)]">
            {notice}
          </div>
        )}

        {/* Create form */}
        {showForm && (
          <form onSubmit={handleCreate} className={`${ICON_CARD} space-y-4`}>
            <h2 className="text-sm font-medium text-[var(--text-primary)]">New SLA definition</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Name</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={200}
                  placeholder="e.g. Masternode availability"
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                />
              </label>
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Metric</span>
                <select
                  value={metric}
                  onChange={(e) => setMetric(e.target.value)}
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                >
                  {METRIC_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </label>
              {metric !== 'availability' && (
                <>
                  <label className="block text-sm">
                    <span className="text-[var(--text-secondary)]">Comparator</span>
                    <select
                      value={comparator}
                      onChange={(e) => setComparator(e.target.value as 'gte' | 'lte')}
                      className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                    >
                      <option value="gte">at least (&ge;)</option>
                      <option value="lte">at most (&le;)</option>
                    </select>
                  </label>
                  <label className="block text-sm">
                    <span className="text-[var(--text-secondary)]">Threshold</span>
                    <input
                      value={threshold}
                      onChange={(e) => setThreshold(e.target.value)}
                      type="number"
                      step="any"
                      required
                      className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                    />
                  </label>
                </>
              )}
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Target attainment (%)</span>
                <input
                  value={targetPercent}
                  onChange={(e) => setTargetPercent(e.target.value)}
                  type="number"
                  step="any"
                  min="0"
                  max="100"
                  required
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                />
              </label>
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Evaluation window</span>
                <select
                  value={windowSeconds}
                  onChange={(e) => setWindowSeconds(e.target.value)}
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                >
                  {WINDOW_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Scheduled reports</span>
                <select
                  value={reportSchedule}
                  onChange={(e) => setReportSchedule(e.target.value)}
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                >
                  <option value="none">None</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </label>
              <label className="block text-sm">
                <span className="text-[var(--text-secondary)]">Node ID (optional — blank = fleet-wide)</span>
                <input
                  value={nodeId}
                  onChange={(e) => setNodeId(e.target.value)}
                  placeholder="uuid"
                  className="mt-1 w-full bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-[var(--text-primary)]"
                />
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm rounded-xl bg-[var(--accent-blue)] text-white hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? 'Creating…' : 'Create SLA'}
              </button>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="px-4 py-2 text-sm rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* Definitions list */}
        {loading ? (
          <div className="text-sm text-[var(--text-tertiary)]">Loading SLA definitions…</div>
        ) : error ? (
          <div className={`${ICON_CARD} flex items-center gap-2 text-sm text-[var(--critical)]`}>
            <AlertTriangle className="w-4 h-4" /> {error}
          </div>
        ) : slas.length === 0 ? (
          <div className={ICON_EMPTY}>
            <p className="text-sm text-[var(--text-tertiary)]">
              No SLA definitions yet. Create one to start tracking compliance.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {slas.map((sla) => {
              const evaluation = sla.evaluation;
              const breached = evaluation?.breached ?? false;
              const expanded = expandedId === sla.id;
              return (
                <div key={sla.id} className={ICON_CARD}>
                  <div className="flex items-center gap-3 flex-wrap">
                    <button
                      onClick={() => toggleExpand(sla.id)}
                      className="flex items-center gap-2 text-left flex-1 min-w-[200px]"
                      aria-expanded={expanded}
                    >
                      {expanded ? (
                        <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-[var(--text-tertiary)]" />
                      )}
                      <span className="text-sm font-medium text-[var(--text-primary)]">{sla.name}</span>
                      {!sla.enabled && (
                        <span className="text-xs px-1.5 py-0.5 rounded-full bg-[var(--bg-hover)] text-[var(--text-muted)]">
                          disabled
                        </span>
                      )}
                    </button>

                    <span className="text-xs text-[var(--text-tertiary)]">
                      {sla.metric}
                      {sla.metric !== 'availability' && ` ${sla.comparator === 'gte' ? '≥' : '≤'} ${sla.threshold}`}
                      {' · target '}{sla.targetPercent}%{' · '}{formatWindow(sla.windowSeconds)}
                      {sla.nodeId ? ' · per-node' : ' · fleet'}
                      {sla.reportSchedule !== 'none' && ` · ${sla.reportSchedule} reports`}
                    </span>

                    {evaluation ? (
                      breached ? (
                        <span className="flex items-center gap-1 text-xs text-[var(--critical)]">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          {evaluation.attainedPercent}% — breached
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs text-[var(--success)]">
                          <CheckCircle className="w-3.5 h-3.5" />
                          {evaluation.attainedPercent}% — met
                        </span>
                      )
                    ) : (
                      <span className="flex items-center gap-1 text-xs text-[var(--text-muted)]">
                        <MinusCircle className="w-3.5 h-3.5" /> not evaluated
                      </span>
                    )}

                    <div className="flex items-center gap-1.5 ml-auto">
                      <a
                        href={`/api/v1/sla/${sla.id}/report?format=csv`}
                        title="Export CSV report"
                        className="p-1.5 rounded-xl text-[var(--text-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Download className="w-4 h-4" />
                      </a>
                      <button
                        onClick={() => handleToggleEnabled(sla)}
                        className="px-2 py-1 text-xs rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        {sla.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        onClick={() => handleDelete(sla)}
                        title="Delete SLA"
                        className="p-1.5 rounded-xl text-[var(--critical)] hover:bg-[var(--bg-hover)]"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="mt-4 pt-4 border-t border-[var(--border-subtle)] space-y-4">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="text-[var(--text-tertiary)]">Exports (trailing 30 days):</span>
                        <a href={`/api/v1/sla/${sla.id}/report?format=csv`} className="text-[var(--accent-blue)] hover:underline">CSV</a>
                        <a href={`/api/v1/sla/${sla.id}/report?format=pdf`} className="text-[var(--accent-blue)] hover:underline">PDF</a>
                        <a href={`/api/v1/sla/${sla.id}/report?format=json`} className="text-[var(--accent-blue)] hover:underline">JSON</a>
                      </div>

                      {detail && detail.sla.id === sla.id ? (
                        <>
                          <div>
                            <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--text-tertiary)] mb-2">
                              Breach history ({detail.breachTotal})
                            </h3>
                            {detail.breaches.length === 0 ? (
                              <p className="text-xs text-[var(--text-muted)]">No breaches recorded.</p>
                            ) : (
                              <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                  <thead>
                                    <tr className="text-left text-[var(--text-tertiary)]">
                                      <th className="py-1 pr-3">Window</th>
                                      <th className="py-1 pr-3">Attained</th>
                                      <th className="py-1 pr-3">Target</th>
                                      <th className="py-1 pr-3">Samples</th>
                                      <th className="py-1">Status</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {detail.breaches.map((b) => (
                                      <tr key={b.id} className="border-t border-[var(--border-subtle)]">
                                        <td className="py-1 pr-3 text-[var(--text-secondary)]">
                                          {new Date(b.windowStart).toLocaleString()} — {new Date(b.windowEnd).toLocaleString()}
                                        </td>
                                        <td className="py-1 pr-3 text-[var(--critical)]">{b.attainedPercent}%</td>
                                        <td className="py-1 pr-3 text-[var(--text-secondary)]">{b.targetPercent}%</td>
                                        <td className="py-1 pr-3 text-[var(--text-secondary)]">{b.passingCount}/{b.sampleCount}</td>
                                        <td className={`py-1 ${b.status === 'open' ? 'text-[var(--critical)]' : 'text-[var(--success)]'}`}>
                                          {b.status}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>

                          <div>
                            <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--text-tertiary)] mb-2">
                              Generated reports ({detail.reports.length})
                            </h3>
                            {detail.reports.length === 0 ? (
                              <p className="text-xs text-[var(--text-muted)]">No reports generated yet.</p>
                            ) : (
                              <ul className="text-xs text-[var(--text-secondary)] space-y-1">
                                {detail.reports.map((r) => (
                                  <li key={r.id}>
                                    {r.schedule} · {r.periodStart.slice(0, 10)} → {r.periodEnd.slice(0, 10)} ·
                                    attained {r.attainedPercent ?? '—'}% · {r.breachCount} breach(es) ·
                                    generated {new Date(r.generatedAt).toLocaleString()}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        </>
                      ) : (
                        <p className="text-xs text-[var(--text-tertiary)]">Loading details…</p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
