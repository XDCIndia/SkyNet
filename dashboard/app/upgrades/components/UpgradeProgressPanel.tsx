'use client';

import { useEffect, useState, useRef } from 'react';
import { CheckCircle2, Clock, AlertCircle, Play, RotateCcw, Server, Loader2, Terminal, Pause, Ban, Bell, FileText } from 'lucide-react';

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
  authHeader: HeadersInit;
  onPlanUpdated: () => void;
}

const THEME = {
  bg: '#0B0F19',
  card: '#111827',
  border: 'rgba(255,255,255,0.06)',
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

export default function UpgradeProgressPanel({
  planId,
  planStatus,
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
  const [showLogs, setShowLogs] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const logsEndRef = useRef<HTMLDivElement>(null);

  const fetchProgress = async () => {
    try {
      const res = await fetch(`/api/upgrades/${planId}/progress`, {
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
      const res = await fetch(`/api/upgrades/${planId}/logs`, {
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
      const res = await fetch(`/api/upgrades/${planId}/audit`, {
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
      const res = await fetch(`/api/upgrades/${planId}/execute`, {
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

  const continuePlan = async () => {
    setContinuing(true);
    setError(null);
    try {
      const res = await fetch(`/api/upgrades/${planId}/continue`, {
        method: 'POST',
        headers: authHeader,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      await fetchProgress();
      if (data.completed) {
        onPlanUpdated();
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setContinuing(false);
    }
  };

  const pausePlan = async () => {
    setPausing(true);
    setError(null);
    try {
      const res = await fetch(`/api/upgrades/${planId}/pause`, {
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
      const res = await fetch(`/api/upgrades/${planId}/resume`, {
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

  const cancelPlan = async () => {
    if (!confirm('Cancel this upgrade plan? Pending and in-progress nodes will be skipped.')) return;
    setCancelling(true);
    setError(null);
    try {
      const res = await fetch(`/api/upgrades/${planId}/cancel`, {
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
      setCancelling(false);
    }
  };

  const completedCount = summary?.completed || 0;
  const totalCount = summary?.total || 0;
  const progressPct = totalCount ? Math.round((completedCount / totalCount) * 100) : 0;
  const canContinue = planStatus === 'in_progress' && (summary?.pending ?? 0) > 0 && (summary?.inProgress ?? 0) === 0;
  const canPause = planStatus === 'in_progress' && ((summary?.inProgress ?? 0) > 0 || (summary?.pending ?? 0) > 0);
  const canResume = planStatus === 'paused';
  const canCancel = planStatus === 'planned' || planStatus === 'in_progress' || planStatus === 'paused';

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
              background: 'rgba(255,255,255,0.06)',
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
              onClick={continuePlan}
              disabled={continuing}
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
              onClick={cancelPlan}
              disabled={cancelling}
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
            background: 'rgba(255,255,255,0.05)',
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
            background: 'rgba(255,255,255,0.05)',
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
    </div>
  );
}
