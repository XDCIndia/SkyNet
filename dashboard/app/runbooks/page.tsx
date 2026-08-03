'use client';

import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import {
  Workflow, RefreshCw, AlertTriangle, CheckCircle2, XCircle,
  Play, Pause, ShieldCheck, ChevronDown, ChevronUp, Zap, Undo2,
} from 'lucide-react';

interface RunbookStep {
  action: string;
  params?: { minutes?: number; check?: string };
  destructive?: boolean;
}

interface Runbook {
  id: string;
  slug: string;
  name: string;
  description: string;
  trigger_type: string;
  mode: 'dry-run' | 'live';
  steps: RunbookStep[];
  approval_timeout_minutes: number;
  is_active: boolean;
  blast_radius: 'node' | 'service' | 'network';
  source_script: string | null;
}

interface RunLogEntry {
  ts: string;
  step: number;
  action: string;
  result: string;
  detail: string;
  simulated?: boolean;
}

interface Run {
  id: string;
  runbook_name: string;
  node_name: string;
  trigger_type: string;
  mode: 'dry-run' | 'live';
  status: string;
  pending_action: string | null;
  approval_requested_at: string | null;
  approved_by: string | null;
  rolled_back_by: string | null;
  rolled_back_at: string | null;
  log: RunLogEntry[];
  started_at: string;
  completed_at: string | null;
}

const STATUS_STYLES: Record<string, string> = {
  running: 'text-blue-400 bg-blue-500/10',
  awaiting_approval: 'text-amber-400 bg-amber-500/10',
  completed: 'text-emerald-400 bg-emerald-500/10',
  failed: 'text-red-400 bg-red-500/10',
  aborted: 'text-gray-400 bg-gray-500/10',
  rejected: 'text-gray-400 bg-gray-500/10',
  rolled_back: 'text-purple-400 bg-purple-500/10',
};

const STEP_LABELS: Record<string, string> = {
  run_diagnostic: 'Run diagnostics',
  wait: 'Wait',
  recheck: 'Re-check',
  restart: 'Restart (approval)',
  add_peers: 'Add peers',
  remove_peers: 'Remove peers (approval)',
};

export default function RunbooksPage() {
  const [runbooks, setRunbooks] = useState<Runbook[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      // These endpoints require an operator key; the token comes from the
      // shared sessionStorage admin-token flow.
      const [rbRes, runsRes] = await Promise.all([
        fetchWithAdminAuth('/api/v1/runbooks', { cache: 'no-store' }),
        fetchWithAdminAuth('/api/v1/runbooks/runs?limit=30', { cache: 'no-store' }),
      ]);
      const rbJson = await rbRes.json();
      const runsJson = await runsRes.json();
      if (!rbJson.success) throw new Error(rbJson.error);
      if (!runsJson.success) throw new Error(runsJson.error);
      setRunbooks(rbJson.data.runbooks);
      setRuns(runsJson.data.runs);
      setError(null);
      setAuthError(null);
    } catch (e) {
      if (e instanceof MissingAdminTokenError) {
        setAuthError('Set your operator admin token first (see Alerts page), then reload.');
      } else {
        setError((e as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);

  const adminAction = async (url: string, body: Record<string, unknown>, errorFallback: string) => {
    setBusyId(url);
    setAuthError(null);
    try {
      const res = await fetchWithAdminAuth(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || errorFallback);
      await load();
    } catch (e) {
      setAuthError(
        e instanceof MissingAdminTokenError
          ? 'Set your operator admin token first (see Alerts page), then retry.'
          : (e as Error).message
      );
    } finally {
      setBusyId(null);
    }
  };

  const toggleRunbook = (rb: Runbook, fields: Record<string, unknown>) =>
    adminAction(`/api/v1/runbooks/${rb.id}/toggle`, fields, 'Toggle failed');

  const decideRun = (run: Run, decision: 'approve' | 'reject') =>
    adminAction(`/api/v1/runbooks/runs/${run.id}/${decision}`, { by: 'operator' }, `${decision} failed`);

  const rollbackRunAction = (run: Run) =>
    adminAction(`/api/v1/runbooks/runs/${run.id}/rollback`, { by: 'operator' }, 'Rollback failed');

  const pendingApprovals = runs.filter((r) => r.status === 'awaiting_approval');

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
              <Workflow className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-[var(--text-primary)]">Auto-Runbook Engine</h1>
              <p className="text-sm text-[var(--text-secondary)]">
                Fixes fire automatically — destructive actions wait for your approval
              </p>
            </div>
          </div>
          <button
            onClick={load}
            className="p-2 rounded-nav bg-white/5 hover:bg-white/10 border border-white/10 transition-colors"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Safety explainer */}
        <div className="flex items-start gap-3 p-4 rounded-xl bg-[var(--accent-blue)]/5 border border-[var(--accent-blue)]/20">
          <ShieldCheck className="w-5 h-5 text-[var(--accent-blue)] mt-0.5 shrink-0" />
          <p className="text-sm text-[var(--text-secondary)]">
            Runbooks start in <span className="text-[var(--text-primary)] font-medium">dry-run</span> —
            they execute the full flow but only <em>log</em> what they would do.
            Flip a runbook to <span className="text-emerald-400 font-medium">live</span> when you trust it.
            Destructive actions always require approval, with a safe timeout, and executed
            actions can be rolled back from the run history.
          </p>
        </div>

        {authError && (
          <div className="flex items-center gap-3 p-4 rounded-xl bg-amber-500/5 border border-amber-500/20">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
            <p className="text-sm text-amber-300">{authError}</p>
          </div>
        )}

        {error && (
          <div className="flex items-center gap-3 p-4 rounded-xl bg-red-500/5 border border-red-500/20">
            <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
            <p className="text-sm text-[var(--text-primary)]">{error}</p>
          </div>
        )}

        {/* Pending approvals */}
        {pendingApprovals.length > 0 && (
          <div className="card-xdc border border-amber-500/30 bg-amber-500/5">
            <h2 className="text-sm font-semibold text-amber-400 uppercase tracking-wide mb-4">
              Approval required ({pendingApprovals.length})
            </h2>
            <div className="space-y-3">
              {pendingApprovals.map((run) => (
                <div key={run.id} className="flex flex-wrap items-center gap-4 p-4 rounded-nav bg-white/[0.04]">
                  <Zap className="w-5 h-5 text-amber-400 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-[var(--text-primary)]">
                      {(STEP_LABELS[run.pending_action ?? ''] || run.pending_action || 'action').replace(' (approval)', '')}{' '}
                      <span className="font-mono">{run.node_name}</span>
                    </div>
                    <div className="text-xs text-[var(--text-secondary)] mt-0.5">
                      {run.runbook_name} · {run.trigger_type} · requested{' '}
                      {run.approval_requested_at ? new Date(run.approval_requested_at).toLocaleTimeString() : ''}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => decideRun(run, 'approve')}
                      disabled={busyId !== null}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-nav bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25 transition-colors text-sm font-medium disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      Approve
                    </button>
                    <button
                      onClick={() => decideRun(run, 'reject')}
                      disabled={busyId !== null}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-nav bg-red-500/15 text-red-400 hover:bg-red-500/25 transition-colors text-sm font-medium disabled:opacity-50"
                    >
                      <XCircle className="w-4 h-4" />
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Runbook playbooks */}
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
            Runbooks
          </h2>
          <div className="grid md:grid-cols-3 gap-6">
            {runbooks.map((rb) => (
              <div key={rb.id} className="card-xdc space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">{rb.name}</div>
                    <div className="text-xs text-[var(--text-secondary)] mt-1">{rb.description}</div>
                  </div>
                  <span className={`px-2.5 py-1 rounded-full text-xs font-medium shrink-0 ${
                    rb.mode === 'live' ? 'text-emerald-400 bg-emerald-500/10' : 'text-amber-400 bg-amber-500/10'
                  }`}>
                    {rb.mode === 'live' ? 'LIVE' : 'DRY-RUN'}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {rb.steps.map((s, i) => (
                    <span key={i} className="px-2 py-1 rounded bg-white/5 text-[10px] text-[var(--text-secondary)]">
                      {i + 1}. {STEP_LABELS[s.action] || s.action}
                      {s.params?.minutes ? ` ${s.params.minutes}m` : ''}
                    </span>
                  ))}
                </div>

                <div className="text-xs text-[var(--text-secondary)]">
                  Trigger: <span className="font-mono">{rb.trigger_type}</span> · approval timeout {rb.approval_timeout_minutes}m
                  {' · blast radius: '}<span className="font-mono">{rb.blast_radius}</span>
                </div>
                {rb.source_script && (
                  <div className="text-[10px] text-[var(--text-secondary)] font-mono">
                    encodes {rb.source_script}
                  </div>
                )}

                <div className="flex gap-2 pt-2 border-t border-white/5">
                  <button
                    onClick={() => toggleRunbook(rb, { is_active: !rb.is_active })}
                    disabled={busyId !== null}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-nav bg-white/5 hover:bg-white/10 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-50"
                  >
                    {rb.is_active ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                    {rb.is_active ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    onClick={() => toggleRunbook(rb, { mode: rb.mode === 'live' ? 'dry-run' : 'live' })}
                    disabled={busyId !== null}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-nav text-xs font-medium transition-colors disabled:opacity-50 ${
                      rb.mode === 'live'
                        ? 'bg-amber-500/15 text-amber-400 hover:bg-amber-500/25'
                        : 'bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25'
                    }`}
                  >
                    {rb.mode === 'live' ? 'Back to dry-run' : 'Go live'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Run history */}
        <div className="card-xdc">
          <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
            Execution History
          </h2>
          {runs.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">
              No runs yet. When an alert matches an active runbook trigger, the run appears here with a full audit log.
            </p>
          ) : (
            <div className="space-y-2">
              {runs.map((run) => (
                <div key={run.id} className="rounded-nav bg-white/[0.03] overflow-hidden">
                  <button
                    onClick={() => setExpandedRun(expandedRun === run.id ? null : run.id)}
                    className="w-full flex items-center gap-3 p-3 text-left hover:bg-white/[0.04] transition-colors"
                  >
                    <span className={`px-2 py-0.5 rounded text-[10px] font-medium ${STATUS_STYLES[run.status] || ''}`}>
                      {run.status.replace(/_/g, ' ').toUpperCase()}
                    </span>
                    <span className="text-sm font-medium text-[var(--text-primary)]">{run.runbook_name}</span>
                    <span className="font-mono text-xs text-[var(--text-secondary)]">{run.node_name}</span>
                    <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                      run.mode === 'live' ? 'text-emerald-400 bg-emerald-500/10' : 'text-amber-400 bg-amber-500/10'
                    }`}>
                      {run.mode}
                    </span>
                    <span className="ml-auto text-xs text-[var(--text-secondary)]">
                      {new Date(run.started_at).toLocaleString()}
                    </span>
                    {expandedRun === run.id ? (
                      <ChevronUp className="w-4 h-4 text-[var(--text-secondary)]" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-[var(--text-secondary)]" />
                    )}
                  </button>
                  {expandedRun === run.id && (
                    <div className="px-3 pb-3 space-y-1.5 border-t border-white/5 pt-3">
                      {(Array.isArray(run.log) ? run.log : []).map((entry, i) => (
                        <div key={i} className="flex items-start gap-2 text-xs">
                          <span className="text-[var(--text-secondary)] font-mono shrink-0">
                            {new Date(entry.ts).toLocaleTimeString()}
                          </span>
                          <span className={`font-medium shrink-0 ${
                            entry.result === 'ok' ? 'text-emerald-400' :
                            entry.result === 'failed' ? 'text-red-400' :
                            entry.result === 'waiting' ? 'text-amber-400' :
                            'text-[var(--text-secondary)]'
                          }`}>
                            {entry.action}
                          </span>
                          <span className="text-[var(--text-secondary)]">
                            {entry.detail}
                            {entry.simulated && <span className="ml-1 text-amber-400/70">(dry-run)</span>}
                          </span>
                        </div>
                      ))}
                      {run.approved_by && (
                        <div className="text-xs text-[var(--text-secondary)] pt-1 border-t border-white/5">
                          Decision by: {run.approved_by}
                        </div>
                      )}
                      {run.rolled_back_by && (
                        <div className="text-xs text-purple-400/90 pt-1 border-t border-white/5">
                          Rolled back by: {run.rolled_back_by}
                          {run.rolled_back_at ? ` · ${new Date(run.rolled_back_at).toLocaleString()}` : ''}
                        </div>
                      )}
                      {(run.status === 'completed' || run.status === 'failed') && run.mode === 'live' && (
                        <div className="pt-2 border-t border-white/5">
                          <button
                            onClick={() => rollbackRunAction(run)}
                            disabled={busyId !== null}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-nav bg-purple-500/15 text-purple-400 hover:bg-purple-500/25 text-xs font-medium transition-colors disabled:opacity-50"
                          >
                            <Undo2 className="w-3.5 h-3.5" />
                            Roll back executed actions
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </DashboardLayout>
  );
}
