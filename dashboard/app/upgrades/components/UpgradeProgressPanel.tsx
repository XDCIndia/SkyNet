'use client';

import { useEffect, useState, useRef } from 'react';
import { CheckCircle2, Clock, AlertCircle, Play, RotateCcw, Server, Loader2, Terminal, Pause, Ban, Bell, FileText, Info } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Toast, useToast } from '@/components/ui/Toast';
import {
  continueUpgradePlan as continueUpgradePlanRequest,
  cancelUpgradePlan as cancelUpgradePlanRequest,
  type GateHistoryEntry,
} from '@/lib/rollout-gate-client';
import RolloutGatePanel, { gateStatusMeta } from './RolloutGatePanel';

interface ProgressNode {
  nodeId: string;
  nodeName: string;
  nodeRole: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  previousVersion: string | null;
  targetVersion: string | null;
  currentVersion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
}

interface ProgressSummary {
  pending: number;
  inProgress: number;
  completed: number;
  failed: number;
  skipped: number;
  total: number;
}

interface CommandLog {
  id: number;
  nodeId: string;
  nodeName: string;
  command: string;
  status: string;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  sentAt: string | null;
  completedAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}

interface AuditEntry {
  id: number;
  action: string;
  actor: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

interface UpgradeProgressPanelProps {
  planId: number;
  planStatus: string;
  planStrategy: string;
  authHeader: HeadersInit;
  onPlanUpdated: () => void;
}

const THEME = {
  bg: '#0B0F19',
  card: '#111827',
  border: 'var(--border-subtle)',
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  accent: '#3B82F6',
  planned: '#64748B',
  in_progress: '#0EA5E9',
  completed: '#22C55E',
  failed: '#EF4444',
  skipped: '#F59E0B',
  paused: '#F59E0B',
  cancelled: '#64748B',
};

function StatusIcon({ status }: { status: string }) {
  if (status === 'completed') return <CheckCircle2 className="w-4 h-4" style={{ color: THEME.completed }} />;
  if (status === 'in_progress') return <Loader2 className="w-4 h-4 animate-spin" style={{ color: THEME.in_progress }} />;
  if (status === 'failed') return <AlertCircle className="w-4 h-4" style={{ color: THEME.failed }} />;
  if (status === 'skipped') return <RotateCcw className="w-4 h-4" style={{ color: THEME.skipped }} />;
  return <Clock className="w-4 h-4" style={{ color: THEME.planned }} />;
}

/**
 * Confirm-dialog copy for "Continue" (#415) — reflects the latest rollout
 * gate verdict so an operator sees whether the canary cohort actually
 * passed before advancing the rollout, rather than clicking through blind.
 * Pure/exported (no React) for the same reason lib/rollout-gate.ts keeps its
 * evaluation logic pure: it is directly unit-testable without a DOM.
 */
export function buildContinueConfirmMessage(gate: GateHistoryEntry | null): string {
  if (!gate) {
    return 'No rollout gate has been evaluated for this plan yet. Continue upgrading the next batch of nodes without a health check?';
  }
  const meta = gateStatusMeta(gate.status);
  const prefix = `Latest rollout gate: ${meta.label.toUpperCase()} (${gate.healthy_percent ?? 0}% healthy, ${gate.cohort} cohort). `;
  return (
    prefix +
    (gate.status === 'passed'
      ? 'Continue upgrading the next batch of nodes?'
      : 'Continuing will advance to the next batch even though the gate has not passed. Continue anyway?')
  );
}

export default function UpgradeProgressPanel({
  planId,
  planStatus,
  planStrategy,
  authHeader,
  onPlanUpdated,
}: UpgradeProgressPanelProps) {
  const [nodes, setNodes] = useState<ProgressNode[]>([]);
  const [summary, setSummary] = useState<ProgressSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<CommandLog[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [latestGate, setLatestGate] = useState<GateHistoryEntry | null>(null);
  const [confirmContinue, setConfirmContinue] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const { toast, showToast, clearToast } = useToast();
  const [showLogs, setShowLogs] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const logsEndRef = useRef<HTMLDivElement>(null);

  const fetchProgress = async () => {
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/progress`, {
        headers: authHeader,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setNodes(data.nodes || []);
      setSummary(data.summary || null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchLogs = async () => {
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/logs`, {
        headers: authHeader,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setLogs(data.logs || []);
    } catch (e: any) {
      console.error('Failed to fetch logs:', e);
    }
  };

  const fetchAudit = async () => {
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/audit`, {
        headers: authHeader,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setAudit(data.audit || []);
    } catch (e: any) {
      console.error('Failed to fetch audit log:', e);
    }
  };

  useEffect(() => {
    setLoading(true);
    fetchProgress();
    if (showLogs) fetchLogs();
    if (showAudit) fetchAudit();

    const interval = setInterval(() => {
      if (planStatus === 'in_progress' || planStatus === 'planned' || planStatus === 'paused') {
        fetchProgress();
      }
      if (showLogs) fetchLogs();
      if (showAudit) fetchAudit();
    }, 3000);

    return () => clearInterval(interval);
  }, [planId, planStatus, showLogs, showAudit]);

  useEffect(() => {
    if (showLogs) fetchLogs();
  }, [showLogs]);

  useEffect(() => {
    if (showAudit) fetchAudit();
  }, [showAudit]);

  useEffect(() => {
    if (showLogs && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs, showLogs]);

  const execute = async () => {
    setExecuting(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/execute`, {
        method: 'POST',
        headers: authHeader,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      await fetchProgress();
      onPlanUpdated();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setExecuting(false);
    }
  };

  // Continue is a state-changing action (it unlocks the next batch and
  // enqueues node commands), so it is confirmed rather than fired directly
  // from the button — see requestContinue/confirmMessage below.
  const continuePlan = async () => {
    setConfirmContinue(false);
    setContinuing(true);
    setError(null);
    try {
      const data = await continueUpgradePlanRequest(planId, authHeader);
      await fetchProgress();
      showToast(
        data.completed
          ? 'All nodes upgraded; plan marked completed.'
          : `Continued: ${data.nextBatchSize ?? 0} node(s) queued, ${data.remaining ?? 0} remaining.`,
        'success'
      );
      if (data.completed) {
        onPlanUpdated();
      }
    } catch (e: any) {
      setError(e.message);
      showToast(e.message, 'error');
    } finally {
      setContinuing(false);
    }
  };

  const requestContinue = () => setConfirmContinue(true);

  const pausePlan = async () => {
    setPausing(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/pause`, {
        method: 'POST',
        headers: authHeader,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      await fetchProgress();
      onPlanUpdated();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPausing(false);
    }
  };

  const resumePlan = async () => {
    setResuming(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/upgrade-plans/${planId}/resume`, {
        method: 'POST',
        headers: authHeader,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      await fetchProgress();
      onPlanUpdated();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setResuming(false);
    }
  };

  // Cancel is the destructive action today's UI can offer as "recommend
  // rollback": it halts forward progress (pending/in-progress nodes are
  // marked skipped) but does NOT revert any node's software version — there
  // is no version-rollback primitive yet (ADR-008 item 3, tracked in #845).
  // Replaces the native confirm() with the shared ConfirmDialog (#381).
  const cancelPlan = async () => {
    setConfirmCancel(false);
    setCancelling(true);
    setError(null);
    try {
      await cancelUpgradePlanRequest(planId, authHeader);
      await fetchProgress();
      showToast('Upgrade plan cancelled. Pending and in-progress nodes were skipped.', 'success');
      onPlanUpdated();
    } catch (e: any) {
      setError(e.message);
      showToast(e.message, 'error');
    } finally {
      setCancelling(false);
    }
  };

  const requestCancel = () => setConfirmCancel(true);

  const completedCount = summary?.completed || 0;
  const totalCount = summary?.total || 0;
  const progressPct = totalCount ? Math.round((completedCount / totalCount) * 100) : 0;
  const canContinue = planStatus === 'in_progress' && (summary?.pending ?? 0) > 0 && (summary?.inProgress ?? 0) === 0;
  const canPause = planStatus === 'in_progress' && ((summary?.inProgress ?? 0) > 0 || (summary?.pending ?? 0) > 0);
  const canResume = planStatus === 'paused';
  const canCancel = planStatus === 'planned' || planStatus === 'in_progress' || planStatus === 'paused';

  const continueConfirmMessage = buildContinueConfirmMessage(latestGate);

  return (
    <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${THEME.border}` }}>
      {error && (
        <div
          style={{
            padding: 12,
            marginBottom: 12,
            borderRadius: 8,
            background: `${THEME.failed}10`,
            border: `1px solid ${THEME.failed}30`,
            color: THEME.failed,
            fontSize: 13,
          }}
        >
          {error}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 14 }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: THEME.textPrimary }}>Progress</span>
            <span style={{ fontSize: 12, color: THEME.textSecondary }}>{completedCount}/{totalCount} nodes ({progressPct}%)</span>
          </div>
          <div
            style={{
              height: 8,
              borderRadius: 4,
              background: 'var(--border-subtle)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                background: planStatus === 'cancelled' ? THEME.cancelled : planStatus === 'failed' ? THEME.failed : THEME.completed,
                transition: 'width 0.3s ease',
              }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          {planStatus === 'planned' && (
            <button
              onClick={execute}
              disabled={executing}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                background: THEME.accent,
                color: 'white',
                border: 'none',
                fontSize: 13,
                fontWeight: 600,
                cursor: executing ? 'not-allowed' : 'pointer',
                opacity: executing ? 0.7 : 1,
              }}
            >
              {executing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Execute Plan
            </button>
          )}
          {canContinue && (
            <button
              onClick={requestContinue}
              disabled={continuing}
              aria-label="Continue upgrade plan to the next batch of nodes"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                background: THEME.in_progress,
                color: 'white',
                border: 'none',
                fontSize: 13,
                fontWeight: 600,
                cursor: continuing ? 'not-allowed' : 'pointer',
                opacity: continuing ? 0.7 : 1,
              }}
            >
              {continuing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Continue
            </button>
          )}
          {canPause && (
            <button
              onClick={pausePlan}
              disabled={pausing}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                background: THEME.paused,
                color: 'white',
                border: 'none',
                fontSize: 13,
                fontWeight: 600,
                cursor: pausing ? 'not-allowed' : 'pointer',
                opacity: pausing ? 0.7 : 1,
              }}
            >
              {pausing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Pause className="w-4 h-4" />}
              Pause
            </button>
          )}
          {canResume && (
            <button
              onClick={resumePlan}
              disabled={resuming}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                background: THEME.in_progress,
                color: 'white',
                border: 'none',
                fontSize: 13,
                fontWeight: 600,
                cursor: resuming ? 'not-allowed' : 'pointer',
                opacity: resuming ? 0.7 : 1,
              }}
            >
              {resuming ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              Resume
            </button>
          )}
          {canCancel && (
            <button
              onClick={requestCancel}
              disabled={cancelling}
              aria-label="Cancel upgrade plan and halt the rollout"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                background: 'transparent',
                color: THEME.failed,
                border: `1px solid ${THEME.failed}50`,
                fontSize: 13,
                fontWeight: 600,
                cursor: cancelling ? 'not-allowed' : 'pointer',
                opacity: cancelling ? 0.7 : 1,
              }}
            >
              {cancelling ? <Loader2 className="w-4 h-4 animate-spin" /> : <Ban className="w-4 h-4" />}
              Cancel
            </button>
          )}
        </div>
      </div>

      {(canContinue || planStatus === 'in_progress') && (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            padding: '8px 12px',
            marginBottom: 14,
            borderRadius: 8,
            background: 'rgba(255,255,255,0.03)',
            border: `1px solid ${THEME.border}`,
            fontSize: 12,
            color: THEME.textMuted,
          }}
        >
          <Info className="w-3.5 h-3.5" style={{ marginTop: 1, flexShrink: 0 }} aria-hidden="true" />
          <span>
            Continue queues the upgrade command for each node&apos;s agent but does not execute it there yet —
            remote node upgrades are not wired up (tracked in #845). Node operators must still apply the update manually.
          </span>
        </div>
      )}

      <RolloutGatePanel
        planId={planId}
        strategy={planStrategy}
        authHeader={authHeader}
        onLatestGateChange={setLatestGate}
      />

      {summary && (
        <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
          {[
            { label: 'Pending', value: summary.pending, color: THEME.planned },
            { label: 'In Progress', value: summary.inProgress, color: THEME.in_progress },
            { label: 'Completed', value: summary.completed, color: THEME.completed },
            { label: 'Failed', value: summary.failed, color: THEME.failed },
            { label: 'Skipped', value: summary.skipped, color: THEME.skipped },
          ].map((s) => (
            <div
              key={s.label}
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                background: 'rgba(255,255,255,0.04)',
                border: `1px solid ${THEME.border}`,
              }}
            >
              <span style={{ fontSize: 11, color: THEME.textSecondary }}>{s.label}: </span>
              <span style={{ fontSize: 12, fontWeight: 700, color: s.color }}>{s.value}</span>
            </div>
          ))}
        </div>
      )}

      {loading ? (
        <div style={{ color: THEME.textSecondary, fontSize: 13 }}>Loading progress...</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {nodes.map((n) => (
            <div
              key={n.nodeId}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: 10,
                borderRadius: 8,
                background: 'rgba(255,255,255,0.03)',
                border: `1px solid ${THEME.border}`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <StatusIcon status={n.status} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: THEME.textPrimary }}>
                    {n.nodeName} <span style={{ color: THEME.textMuted, fontWeight: 400 }}>({n.nodeRole})</span>
                  </div>
                  <div style={{ fontSize: 11, color: THEME.textSecondary }}>
                    {n.previousVersion || 'unknown'} → {n.targetVersion || 'unknown'}
                    {n.currentVersion && n.currentVersion !== n.previousVersion && (
                      <span style={{ marginLeft: 6, color: THEME.textMuted }}>(current: {n.currentVersion})</span>
                    )}
                  </div>
                  {n.errorMessage && (
                    <div style={{ fontSize: 11, color: THEME.failed, marginTop: 4 }}>{n.errorMessage}</div>
                  )}
                </div>
              </div>
              <span
                style={{
                  padding: '3px 8px',
                  borderRadius: 6,
                  background:
                    n.status === 'completed'
                      ? `${THEME.completed}15`
                      : n.status === 'failed'
                        ? `${THEME.failed}15`
                        : n.status === 'in_progress'
                          ? `${THEME.in_progress}15`
                          : n.status === 'skipped'
                            ? `${THEME.skipped}15`
                            : 'rgba(255,255,255,0.05)',
                  color:
                    n.status === 'completed'
                      ? THEME.completed
                      : n.status === 'failed'
                        ? THEME.failed
                        : n.status === 'in_progress'
                          ? THEME.in_progress
                          : n.status === 'skipped'
                            ? THEME.skipped
                            : THEME.textSecondary,
                  fontSize: 11,
                  fontWeight: 600,
                  textTransform: 'capitalize',
                }}
              >
                {n.status.replace('_', ' ')}
              </span>
            </div>
          ))}
          {nodes.length === 0 && !loading && (
            <div style={{ color: THEME.textSecondary, fontSize: 13, textAlign: 'center', padding: 20 }}>
              <Server className="w-8 h-8" style={{ margin: '0 auto 8px', opacity: 0.4 }} />
              No progress data yet. Execute the plan to begin.
            </div>
          )}
        </div>
      )}

      {/* Audit Log */}
      <div style={{ marginTop: 16 }}>
        <button
          onClick={() => setShowAudit((s) => !s)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--bg-hover)',
            border: `1px solid ${THEME.border}`,
            color: THEME.textSecondary,
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          <FileText className="w-4 h-4" />
          {showAudit ? 'Hide Audit Log' : 'Show Audit Log'}
          {audit.length > 0 && (
            <span style={{ marginLeft: 4, padding: '2px 6px', borderRadius: 4, background: THEME.accent, color: 'white', fontSize: 10 }}>
              {audit.length}
            </span>
          )}
        </button>

        {showAudit && (
          <div
            style={{
              marginTop: 10,
              padding: 12,
              borderRadius: 8,
              background: '#0a0d14',
              border: `1px solid ${THEME.border}`,
              fontFamily: 'monospace',
              fontSize: 12,
              maxHeight: 320,
              overflow: 'auto',
            }}
          >
            {audit.length === 0 && <div style={{ color: THEME.textMuted }}>No audit entries yet.</div>}
            {audit.map((entry) => (
              <div key={entry.id} style={{ marginBottom: 8, paddingBottom: 8, borderBottom: `1px solid ${THEME.border}` }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ color: THEME.textMuted }}>[{new Date(entry.createdAt).toLocaleTimeString()}]</span>
                  <span style={{ color: THEME.textPrimary, fontWeight: 600, textTransform: 'uppercase', fontSize: 10 }}>{entry.action}</span>
                  <span style={{ color: THEME.textSecondary }}>by {entry.actor}</span>
                </div>
                {entry.details && Object.keys(entry.details).length > 0 && (
                  <pre
                    style={{
                      margin: '4px 0 0',
                      padding: 6,
                      borderRadius: 4,
                      background: 'rgba(255,255,255,0.04)',
                      color: THEME.textSecondary,
                      fontSize: 11,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {JSON.stringify(entry.details, null, 2)}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Execution Logs */}
      <div style={{ marginTop: 16 }}>
        <button
          onClick={() => setShowLogs((s) => !s)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--bg-hover)',
            border: `1px solid ${THEME.border}`,
            color: THEME.textSecondary,
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          <Terminal className="w-4 h-4" />
          {showLogs ? 'Hide Agent Logs' : 'Show Agent Logs'}
          {logs.length > 0 && (
            <span style={{ marginLeft: 4, padding: '2px 6px', borderRadius: 4, background: THEME.accent, color: 'white', fontSize: 10 }}>
              {logs.length}
            </span>
          )}
        </button>

        {showLogs && (
          <div
            style={{
              marginTop: 10,
              padding: 12,
              borderRadius: 8,
              background: '#0a0d14',
              border: `1px solid ${THEME.border}`,
              fontFamily: 'monospace',
              fontSize: 12,
              maxHeight: 320,
              overflow: 'auto',
            }}
          >
            {logs.length === 0 && <div style={{ color: THEME.textMuted }}>No logs yet.</div>}
            {logs.map((log) => (
              <div key={log.id} style={{ marginBottom: 10, borderBottom: `1px solid ${THEME.border}`, paddingBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <span style={{ color: THEME.textMuted }}>[{new Date(log.createdAt).toLocaleTimeString()}]</span>
                  <span style={{ color: THEME.textPrimary, fontWeight: 600 }}>{log.nodeName}</span>
                  <span
                    style={{
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: 10,
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      background:
                        log.status === 'completed'
                          ? `${THEME.completed}20`
                          : log.status === 'failed'
                            ? `${THEME.failed}20`
                            : log.status === 'sent'
                              ? `${THEME.in_progress}20`
                              : 'rgba(255,255,255,0.08)',
                      color:
                        log.status === 'completed'
                          ? THEME.completed
                          : log.status === 'failed'
                            ? THEME.failed
                            : log.status === 'sent'
                              ? THEME.in_progress
                              : THEME.textSecondary,
                    }}
                  >
                    {log.status}
                  </span>
                </div>
                <div style={{ color: THEME.textSecondary, marginLeft: 8 }}>
                  command: <span style={{ color: THEME.textPrimary }}>{log.command}</span>
                  {log.acknowledgedAt && (
                    <span style={{ color: THEME.textMuted, marginLeft: 8 }}>
                      ack by {log.acknowledgedBy || 'unknown'} at {new Date(log.acknowledgedAt).toLocaleTimeString()}
                    </span>
                  )}
                </div>
                {log.result && Object.keys(log.result).length > 0 && (
                  <pre
                    style={{
                      margin: '6px 0 0',
                      padding: 8,
                      borderRadius: 4,
                      background: 'rgba(255,255,255,0.04)',
                      color: THEME.textSecondary,
                      fontSize: 11,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {JSON.stringify(log.result, null, 2)}
                  </pre>
                )}
                {log.errorMessage && (
                  <div style={{ color: THEME.failed, marginTop: 4, fontSize: 11 }}>{log.errorMessage}</div>
                )}
              </div>
            ))}
            <div ref={logsEndRef} />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmContinue}
        title="Continue rollout?"
        message={continueConfirmMessage}
        confirmLabel="Continue"
        cancelLabel="Cancel"
        onConfirm={continuePlan}
        onCancel={() => setConfirmContinue(false)}
      />

      <ConfirmDialog
        open={confirmCancel}
        title="Cancel upgrade plan?"
        message="Pending and in-progress nodes will be skipped. This halts the rollout but does not revert any node to a previous client version — there is no version-rollback action yet (tracked in #845)."
        confirmLabel="Cancel Plan"
        cancelLabel="Keep Going"
        onConfirm={cancelPlan}
        onCancel={() => setConfirmCancel(false)}
      />

      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
    </div>
  );
}
