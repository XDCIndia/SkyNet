'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  AlertCircle,
  X,
  Loader2,
  Stethoscope,
  Lightbulb,
} from 'lucide-react';
import type { AlertHistory } from '../constants';
import { SEVERITY_DOT_COLOR } from '../constants';

export function StatusBadge({ status }: { status: string }) {
  const styles = {
    firing: 'bg-[var(--critical)]/10 text-[var(--critical)]',
    acknowledged: 'bg-[var(--warning)]/10 text-[var(--warning)]',
    resolved: 'bg-[var(--success)]/10 text-[var(--success)]',
  };

  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl ${styles[status as keyof typeof styles]}`}>
      {status?.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

/**
 * [#101] Chronological vertical timeline for alert history — a connecting
 * line down the left edge with a severity-colored dot per alert, grouped by
 * day. Renders the same page of `history` data as the list view.
 */
export function AlertTimeline({
  items,
  onDiagnose,
}: {
  items: AlertHistory[];
  onDiagnose: (nodeId: string, nodeName: string, alertTitle: string) => void;
}) {
  // Group consecutive items by calendar day, preserving the incoming order.
  const groups: { dayLabel: string; items: AlertHistory[] }[] = [];
  for (const item of items) {
    const dayLabel = new Date(item.firedAt).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.dayLabel === dayLabel) {
      lastGroup.items.push(item);
    } else {
      groups.push({ dayLabel, items: [item] });
    }
  }

  return (
    <div className="space-y-6" aria-label="Alert timeline, chronological">
      {groups.map(group => (
        <div key={group.dayLabel}>
          <p className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-3">
            {group.dayLabel}
          </p>
          <div className="relative pl-6 space-y-4 border-l-2 border-[var(--border-subtle)] ml-1.5">
            {group.items.map(item => (
              <div key={item.id} className="relative">
                <span
                  className={`absolute -left-[1.78rem] top-1 w-3 h-3 rounded-full ring-2 ring-[var(--bg-body)] ${
                    SEVERITY_DOT_COLOR[item.severity] || SEVERITY_DOT_COLOR.info
                  }`}
                  aria-hidden="true"
                />
                <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-[var(--text-primary)] truncate">{item.title}</p>
                      <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-[var(--text-tertiary)]">
                        <StatusBadge status={item.status} />
                        <span>{new Date(item.firedAt).toLocaleTimeString()}</span>
                        {item.nodeName && (
                          <span className="text-[var(--accent-blue)]">{item.nodeName}</span>
                        )}
                      </div>
                      {item.message && (
                        <p className="text-sm text-[var(--text-secondary)] mt-1.5">{item.message}</p>
                      )}
                    </div>
                    {item.nodeId && (
                      <button
                        type="button"
                        onClick={() => onDiagnose(item.nodeId!, item.nodeName || 'Node', item.title)}
                        title="Run the node-doctor diagnosis for this alert's node"
                        aria-label={`Diagnose node ${item.nodeName || item.nodeId} for this alert`}
                        className="flex-shrink-0 p-1.5 min-w-[32px] min-h-[32px] flex items-center justify-center bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors"
                      >
                        <Stethoscope className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * [#101] AI-diagnosis slide-over. Deliberately NOT a new LLM integration —
 * it fetches the existing deterministic node-doctor narrative
 * (services/node-doctor.ts, issue #68, already wired at
 * GET /api/v1/nodes/[id]/diagnosis and already shown as a banner on the node
 * detail page). This panel gives alerts the same "click alert → see why"
 * flow the issue asked for, reusing that service instead of inventing a
 * fake AI surface. See PR description for the reasoning.
 */
export function DiagnosisPanel({
  target,
  onClose,
}: {
  target: { nodeId: string; nodeName: string; alertTitle: string } | null;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<{
    status: 'healthy' | 'warning' | 'critical';
    narrative: string;
    recommendations: string[];
    timestamp: string;
  } | null>(null);

  useEffect(() => {
    if (!target) {
      setDiagnosis(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/v1/nodes/${target.nodeId}/diagnosis`, { cache: 'no-store' })
      .then(res => res.json().then(body => ({ ok: res.ok, body })))
      .then(({ ok, body }) => {
        if (cancelled) return;
        if (!ok || body?.error) {
          setError(body?.error || 'Diagnosis unavailable for this node.');
          setDiagnosis(null);
        } else {
          setDiagnosis(body);
        }
      })
      .catch(() => {
        if (!cancelled) setError('Network error — could not reach the diagnosis service.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  const statusColor =
    diagnosis?.status === 'critical'
      ? 'text-[var(--critical)] border-[var(--critical)]/30 bg-[var(--critical)]/10'
      : diagnosis?.status === 'warning'
      ? 'text-[var(--warning)] border-[var(--warning)]/30 bg-[var(--warning)]/10'
      : 'text-[var(--success)] border-[var(--success)]/30 bg-[var(--success)]/10';

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="Close diagnosis panel"
        onClick={onClose}
        className="absolute inset-0 bg-black/50 cursor-default"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Node diagnosis for ${target.nodeName}`}
        className="relative w-full max-w-md h-full bg-[var(--bg-card)] border-l border-[var(--border-subtle)] shadow-lg overflow-y-auto"
      >
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] sticky top-0 bg-[var(--bg-card)]">
          <div className="flex items-center gap-2 min-w-0">
            <Stethoscope className="w-4 h-4 text-[var(--accent-blue)] flex-shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h3 className="text-base font-medium text-[var(--text-primary)] truncate">Node diagnosis</h3>
              <p className="text-xs text-[var(--text-tertiary)] truncate">{target.nodeName}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl flex-shrink-0"
            aria-label="Close dialog"
          >
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <div className="flex items-start gap-2 text-xs text-[var(--text-tertiary)]">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <span>Triggered by alert: <span className="text-[var(--text-secondary)]">{target.alertTitle}</span></span>
          </div>

          {loading && (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 text-[var(--accent-blue)] animate-spin" aria-hidden="true" />
            </div>
          )}

          {!loading && error && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {!loading && !error && diagnosis && (
            <>
              <div className={`rounded-xl border p-3 ${statusColor}`}>
                <p className="text-xs font-medium uppercase tracking-wider mb-1">{diagnosis.status}</p>
                <p className="text-sm">{diagnosis.narrative}</p>
              </div>

              {diagnosis.recommendations.length > 0 && (
                <div>
                  <p className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                    <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />
                    Recommended next steps
                  </p>
                  <ul className="space-y-1.5">
                    {diagnosis.recommendations.map((r, i) => (
                      <li key={i} className="text-sm text-[var(--text-secondary)] flex items-start gap-2">
                        <span className="text-[var(--text-tertiary)]" aria-hidden="true">{i + 1}.</span>
                        {r}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <p className="text-xs text-[var(--text-tertiary)] pt-2 border-t border-[var(--border-subtle)]">
                Rule-based diagnosis, generated {new Date(diagnosis.timestamp).toLocaleString()}. Not an LLM —
                deterministic heuristics over sync state, peers and recent alerts (node-doctor, #68).
              </p>

              <Link
                href={`/nodes/${target.nodeId}`}
                className="inline-flex items-center gap-1.5 text-sm text-[var(--accent-blue)] hover:underline"
              >
                View full node detail
              </Link>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
