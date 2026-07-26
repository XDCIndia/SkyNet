'use client';

import { useState, useEffect, useCallback } from 'react';
import { RefreshCw, RotateCcw, ChevronDown, ChevronUp, CheckCircle2, XCircle, Clock, Zap, Shield } from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface RestartEvent {
  id: number;
  node_id: string;
  restarted_at: string;
  reason: string | null;
  restart_type: 'soft' | 'hard' | 'recovery';
  result: 'pending' | 'success' | 'failed';
  blocks_before: number | null;
  blocks_after: number | null;
  client_type: string | null;
}

interface RestartHistoryProps {
  nodeId: string;
}

function formatTimeAgo(timestamp: string): string {
  const diff = Date.now() - new Date(timestamp).getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return `${seconds}s ago`;
}

function ResultBadge({ result }: { result: RestartEvent['result'] }) {
  const styles: Record<string, string> = {
    success: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
    failed:  'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
    pending: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
  };
  const icons: Record<string, React.ReactNode> = {
    success: <CheckCircle2 className="w-3 h-3" />,
    failed:  <XCircle className="w-3 h-3" />,
    pending: <Clock className="w-3 h-3 animate-pulse" />,
  };
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-xl border ${styles[result] ?? styles.pending}`}>
      {icons[result]}
      {result?.charAt(0).toUpperCase() + result.slice(1)}
    </span>
  );
}

function TypeBadge({ type }: { type: RestartEvent['restart_type'] }) {
  const styles: Record<string, string> = {
    soft:     'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]',
    hard:     'bg-[var(--purple)]/10 text-[var(--purple)]',
    recovery: 'bg-[var(--warning)]/10 text-[var(--warning)]',
  };
  return (
    <span className={`px-2 py-0.5 text-xs rounded-xl font-mono ${styles[type] ?? styles.soft}`}>
      {type}
    </span>
  );
}

export default function RestartHistory({ nodeId }: RestartHistoryProps) {
  const [restarts, setRestarts] = useState<RestartEvent[]>([]);
  const [autoHealEnabled, setAutoHealEnabled] = useState(true);
  const [restartCount, setRestartCount] = useState(0);
  const [lastRestartAt, setLastRestartAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [toggling, setToggling] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const fetchRestarts = useCallback(async () => {
    if (!nodeId || nodeId === 'undefined') return;

    try {
      const res = await fetch(`/api/v1/nodes/${nodeId}/restarts`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setRestarts(data.restarts ?? []);
        setAutoHealEnabled(data.autoHealEnabled ?? true);
        setRestartCount(data.restartCount ?? 0);
        setLastRestartAt(data.lastRestartAt ?? null);
      }
    } catch (err) {
      console.error('[RestartHistory] fetch error:', err);
    } finally {
      setLoading(false);
    }
  }, [nodeId]);

  useEffect(() => {
    if (!nodeId || nodeId === 'undefined') return;

    fetchRestarts();
    const interval = setInterval(fetchRestarts, 30_000);
    return () => clearInterval(interval);
  }, [fetchRestarts, nodeId]);

  const toggleAutoHeal = async () => {
    setToggling(true);
    try {
      // PATCH is operator-gated (#520): send the admin token.
      const res = await fetchWithAdminAuth(`/api/v1/nodes/${nodeId}/restarts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoHealEnabled: !autoHealEnabled }),
      });
      if (res.ok) setAutoHealEnabled(!autoHealEnabled);
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        alert('Admin token required to toggle auto-heal. Set it on an admin page (e.g. Alerts) first.');
        return;
      }
      console.error('[RestartHistory] toggle error:', err);
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="card-xdc">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)]">
            <RotateCcw className={ICON_CARD} />
          </div>
          <div>
            <h2 className="text-base font-medium">Auto-Heal &amp; Restart History</h2>
            <p className="text-xs text-[var(--text-muted)]">
              {restartCount} total restart{restartCount !== 1 ? 's' : ''}
              {lastRestartAt ? ` · Last: ${formatTimeAgo(lastRestartAt)}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Auto-heal toggle */}
          <div className="flex items-center gap-2">
            <Shield className={`w-4 h-4 ${autoHealEnabled ? 'text-[var(--success)]' : 'text-[var(--text-muted)]'}`} />
            <span className="text-xs text-[var(--text-muted)]">Auto-heal</span>
            <button
              onClick={toggleAutoHeal}
              disabled={toggling}
              className={`relative w-10 h-5 rounded-full transition-colors duration-200 focus:outline-none ${
                autoHealEnabled ? 'bg-[var(--success)]' : 'bg-[var(--bg-input)]'
              } ${toggling ? 'opacity-50 cursor-wait' : 'cursor-pointer'}`}
              title={autoHealEnabled ? 'Disable auto-heal' : 'Enable auto-heal'}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform duration-200 ${
                  autoHealEnabled ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {/* Refresh */}
          <button
            onClick={fetchRestarts}
            className="p-1.5 hover:bg-[var(--bg-input)] rounded-xl text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>

          {/* Collapse — #286: add aria-expanded + aria-controls */}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="p-1.5 hover:bg-[var(--bg-input)] rounded-xl text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
            aria-expanded={!collapsed}
            aria-controls="restart-history-body"
            aria-label={collapsed ? 'Expand restart history' : 'Collapse restart history'}
          >
            {collapsed ? <ChevronDown className="w-4 h-4" aria-hidden="true" /> : <ChevronUp className="w-4 h-4" aria-hidden="true" />}
          </button>
        </div>
      </div>

      {/* Auto-heal status banner */}
      <div className={`flex items-center gap-2 px-3 py-2 rounded-xl mb-4 text-xs ${
        autoHealEnabled
          ? 'bg-[var(--success)]/10 border border-[var(--success)]/20 text-[var(--success)]'
          : 'bg-[var(--bg-hover)] border border-[var(--border-input)] text-[var(--text-muted)]'
      }`}>
        <Zap className="w-3.5 h-3.5" />
        {autoHealEnabled
          ? 'Auto-heal is active — SkyOne will automatically restart this node when a block stall is detected (5+ min, 3+ peers).'
          : 'Auto-heal is disabled — the node will not be restarted automatically on stall.'}
      </div>

      {/* Collapsible timeline */}
      {!collapsed && (
        <div id="restart-history-body">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-[var(--text-muted)]">
              <RefreshCw className="w-5 h-5 animate-spin mr-2" />
              Loading restart history…
            </div>
          ) : restarts.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className={`${ICON_EMPTY} text-[var(--success)]`} />}
              title="No restarts recorded yet"
              description="Auto-heal restart events will appear here when SkyNet detects a block stall and triggers a recovery. This node has been running without interruption."
            />
          ) : (
            <div className="relative">
              {/* Timeline line */}
              <div className="absolute left-4 top-0 bottom-0 w-px bg-[var(--bg-input)]" />

              <div className="space-y-4 pl-10">
                {restarts.map((r) => (
                  <div key={r.id} className="relative">
                    {/* Timeline dot */}
                    <div className={`absolute -left-[26px] top-2 w-2.5 h-2.5 rounded-full border-2 border-[var(--border-card)] ${
                      r.result === 'success' ? 'bg-[var(--success)]'
                      : r.result === 'failed'  ? 'bg-[var(--critical)]'
                      :                          'bg-[var(--warning)] animate-pulse'
                    }`} />

                    <div className="bg-[var(--bg-hover)] rounded-xl px-4 py-3 border border-[var(--border-subtle)] hover:border-[var(--border-input)] transition-colors">
                      <div className="flex flex-wrap items-center gap-2 mb-2">
                        <ResultBadge result={r.result} />
                        <TypeBadge type={r.restart_type} />
                        {r.client_type && (
                          <span className="px-2 py-0.5 text-xs rounded-xl bg-[var(--bg-hover)] text-[var(--text-secondary)] font-mono">
                            {r.client_type}
                          </span>
                        )}
                        <span className="ml-auto text-xs text-[var(--text-muted)]">
                          {formatTimeAgo(r.restarted_at)}
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-4 text-xs text-[var(--text-secondary)]">
                        <span>
                          <span className="text-[var(--text-muted)]">Reason: </span>
                          <span className="font-medium text-[var(--text-primary)]">
                            {r.reason ?? 'unknown'}
                          </span>
                        </span>
                        {r.blocks_before !== null && (
                          <span>
                            <span className="text-[var(--text-muted)]">Block before: </span>
                            <span className="font-mono text-[var(--text-primary)]">{r.blocks_before.toLocaleString()}</span>
                          </span>
                        )}
                        {r.blocks_after !== null && (
                          <span>
                            <span className="text-[var(--text-muted)]">Block after: </span>
                            <span className="font-mono text-[var(--success)]">{r.blocks_after.toLocaleString()}</span>
                          </span>
                        )}
                        <span className="text-[var(--text-secondary)]">
                          {new Date(r.restarted_at).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
