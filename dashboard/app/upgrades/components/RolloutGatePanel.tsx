'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  ShieldQuestion,
  ChevronDown,
  ChevronUp,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { Toast, useToast } from '@/components/ui/Toast';
import {
  fetchGateHistory,
  evaluateGate,
  type GateHistoryEntry,
  type GateRowStatus,
} from '@/lib/rollout-gate-client';

const THEME = {
  card: 'rgba(255,255,255,0.03)',
  border: 'rgba(255,255,255,0.06)',
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  accent: '#3B82F6',
  passed: '#22C55E',
  failed: '#EF4444',
  halted: '#F59E0B',
  pending: '#64748B',
};

/**
 * Label + color for a gate row's status. Exported (pure, no React) so the
 * mapping is unit-testable without rendering — mirrors the "pure functions
 * only" discipline lib/rollout-gate.ts documents for the engine itself.
 */
export function gateStatusMeta(status: GateRowStatus): { label: string; color: string; description: string } {
  switch (status) {
    case 'passed':
      return { label: 'Passed', color: THEME.passed, description: 'Cohort is healthy — safe to continue.' };
    case 'failed':
      return { label: 'Failed', color: THEME.failed, description: 'Cohort is unhealthy — do not continue without review.' };
    case 'halted':
      return {
        label: 'Halted',
        color: THEME.halted,
        description: 'No verifiable metrics — the gate could not check this cohort.',
      };
    default:
      return { label: 'Pending', color: THEME.pending, description: 'Evaluation has not completed yet.' };
  }
}

export function GateStatusBadge({ status }: { status: GateRowStatus }) {
  const meta = gateStatusMeta(status);
  const Icon = status === 'passed' ? ShieldCheck : status === 'failed' ? ShieldAlert : ShieldQuestion;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 999,
        background: `${meta.color}15`,
        color: meta.color,
        fontSize: 12,
        fontWeight: 600,
        border: `1px solid ${meta.color}30`,
      }}
    >
      <Icon className="w-3.5 h-3.5" aria-hidden="true" />
      {meta.label}
    </span>
  );
}

function timeAgo(ts: string | null): string {
  if (!ts) return 'never';
  const diff = Date.now() - new Date(ts).getTime();
  const s = Math.floor(diff / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ago`;
  if (h > 0) return `${h}h ago`;
  if (m > 0) return `${m}m ago`;
  return `${s}s ago`;
}

/** Per-node verdict breakdown plus the aggregate summary for one gate row. */
export function GateVerdictDetails({ entry }: { entry: GateHistoryEntry }) {
  const verdict = entry.results;
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginBottom: 10 }}>
        <GateStatusBadge status={entry.status} />
        <span style={{ fontSize: 12, color: THEME.textSecondary }}>
          {entry.cohort === 'canary' ? 'Canary cohort' : 'Full fleet'} • {entry.node_ids.length} node
          {entry.node_ids.length !== 1 ? 's' : ''}
        </span>
        {entry.healthy_percent !== null && (
          <span style={{ fontSize: 12, color: THEME.textSecondary }}>
            {verdict ? `${verdict.healthy}/${verdict.total} healthy` : ''} ({entry.healthy_percent}%)
          </span>
        )}
        <span style={{ fontSize: 12, color: THEME.textMuted }}>
          evaluated {timeAgo(entry.evaluated_at)}
          {entry.evaluated_by ? ` by ${entry.evaluated_by}` : ''}
        </span>
      </div>
      <p style={{ fontSize: 12, color: THEME.textSecondary, margin: '0 0 10px' }}>
        {gateStatusMeta(entry.status).description}
      </p>
      {verdict && verdict.perNode.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {verdict.perNode.map((n) => (
            <div
              key={n.nodeId}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '6px 10px',
                borderRadius: 8,
                background: THEME.card,
                border: `1px solid ${THEME.border}`,
                fontSize: 12,
              }}
            >
              <span style={{ color: n.healthy ? THEME.passed : THEME.failed, fontWeight: 600, flexShrink: 0 }}>
                {n.healthy ? 'Healthy' : 'Unhealthy'}
              </span>
              <span style={{ color: THEME.textMuted, wordBreak: 'break-all' }}>{n.nodeId}</span>
              {n.reasons.length > 0 && (
                <span style={{ color: THEME.textSecondary }}>— {n.reasons.join('; ')}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {entry.notes && (
        <div style={{ marginTop: 8, fontSize: 12, color: THEME.textSecondary }}>Notes: {entry.notes}</div>
      )}
    </div>
  );
}

interface RolloutGatePanelProps {
  planId: number;
  strategy: string;
  authHeader: HeadersInit;
  /** Notified with the most recent gate row (or null) whenever it changes,
   * so the parent progress panel can gate its own Continue confirmation on
   * the latest verdict without duplicating the fetch. */
  onLatestGateChange?: (entry: GateHistoryEntry | null) => void;
}

export default function RolloutGatePanel({ planId, strategy, authHeader, onLatestGateChange }: RolloutGatePanelProps) {
  const [history, setHistory] = useState<GateHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [evaluating, setEvaluating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [cohort, setCohort] = useState<'canary' | 'fleet'>('canary');
  const { toast, showToast, clearToast } = useToast();

  const load = useCallback(async () => {
    try {
      setError(null);
      const rows = await fetchGateHistory(planId, authHeader);
      setHistory(rows);
      onLatestGateChange?.(rows[0] ?? null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
    // authHeader/onLatestGateChange intentionally excluded: the caller
    // (UpgradeProgressPanel) passes a fresh object literal and a stable
    // setState setter on every render, and re-running this on every parent
    // render (rather than only when the plan changes) would poll the gate
    // history far more than intended — same pattern as this file's sibling
    // UpgradeProgressPanel.tsx, which excludes its own authHeader prop too.
  }, [planId]);

  useEffect(() => {
    load();
  }, [load]);

  const runEvaluate = async () => {
    setEvaluating(true);
    setError(null);
    try {
      const entry = await evaluateGate(planId, { cohort }, authHeader);
      setHistory((prev) => [entry, ...prev]);
      onLatestGateChange?.(entry);
      const meta = gateStatusMeta(entry.status);
      showToast(`Gate evaluated: ${meta.label} (${entry.healthy_percent ?? 0}% healthy)`, entry.status === 'passed' ? 'success' : 'error');
    } catch (e: any) {
      showToast(e.message || 'Gate evaluation failed', 'error');
    } finally {
      setEvaluating(false);
    }
  };

  const latest = history[0];

  return (
    <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${THEME.border}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 600, color: THEME.textPrimary }}>Rollout Health Gate</div>
          <div style={{ fontSize: 12, color: THEME.textSecondary }}>
            {strategy === 'canary'
              ? 'Verifies the canary cohort before recommending a fleet-wide continue.'
              : 'Verifies cohort health against the configured thresholds.'}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <label htmlFor={`gate-cohort-${planId}`} style={{ fontSize: 12, color: THEME.textSecondary }}>
            Cohort
          </label>
          <select
            id={`gate-cohort-${planId}`}
            value={cohort}
            onChange={(e) => setCohort(e.target.value === 'fleet' ? 'fleet' : 'canary')}
            style={{
              background: 'rgba(255,255,255,0.04)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              padding: '6px 8px',
              borderRadius: 8,
              fontSize: 12,
            }}
          >
            <option value="canary">Canary</option>
            <option value="fleet">Fleet</option>
          </select>
          <button
            onClick={runEvaluate}
            disabled={evaluating}
            aria-label="Evaluate rollout gate now"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              borderRadius: 8,
              background: THEME.accent,
              color: 'white',
              border: 'none',
              fontSize: 12,
              fontWeight: 600,
              cursor: evaluating ? 'not-allowed' : 'pointer',
              opacity: evaluating ? 0.7 : 1,
            }}
          >
            {evaluating ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
            Evaluate Now
          </button>
        </div>
      </div>

      {error && (
        <div style={{ marginBottom: 10, fontSize: 12, color: THEME.failed }}>{error}</div>
      )}

      {loading ? (
        <div style={{ fontSize: 13, color: THEME.textSecondary }}>Loading gate history...</div>
      ) : !latest ? (
        <div
          style={{
            padding: 14,
            borderRadius: 10,
            background: THEME.card,
            border: `1px solid ${THEME.border}`,
            fontSize: 13,
            color: THEME.textSecondary,
          }}
        >
          No gate evaluations yet for this plan. Run one before recommending continue or halt.
        </div>
      ) : (
        <div style={{ padding: 14, borderRadius: 10, background: THEME.card, border: `1px solid ${THEME.border}` }}>
          <GateVerdictDetails entry={latest} />
        </div>
      )}

      {history.length > 1 && (
        <div style={{ marginTop: 10 }}>
          <button
            onClick={() => setShowHistory((s) => !s)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '6px 10px',
              borderRadius: 8,
              background: 'rgba(255,255,255,0.05)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textSecondary,
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {showHistory ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
            {showHistory ? 'Hide' : 'Show'} history ({history.length - 1} earlier)
          </button>
          {showHistory && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {history.slice(1).map((entry) => (
                <div key={entry.id} style={{ padding: 12, borderRadius: 8, background: THEME.card, border: `1px solid ${THEME.border}` }}>
                  <GateVerdictDetails entry={entry} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
    </div>
  );
}
