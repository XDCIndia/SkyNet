'use client';

/**
 * PeerInjectionWidget — Issue #40
 * Shows last peer injection event and allows triggering a new injection.
 * Displays: "Last peer injection: 5 min ago (+12 peers)"
 */

import { useState, useEffect, useCallback } from 'react';
import { Users, RefreshCw, CheckCircle, AlertCircle } from 'lucide-react';
import { fetchWithAdminAuth } from '@/lib/admin-token';

interface InjectionEvent {
  injectedCount: number;
  failedCount: number;
  source: string;
  injectedAt: string;
}

interface PeerInjectionWidgetProps {
  nodeId: string;
}

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export default function PeerInjectionWidget({ nodeId }: PeerInjectionWidgetProps) {
  const [latest, setLatest] = useState<InjectionEvent | null>(null);
  const [injecting, setInjecting] = useState(false);
  const [result, setResult] = useState<{ injected: number; failed: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchLatest = useCallback(async () => {
    if (!nodeId || nodeId === 'undefined') return;

    try {
      const res = await fetch(`/api/v1/nodes/${nodeId}/peer-injection`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setLatest(data.latest);
      }
    } catch {
      // Silently ignore
    }
  }, [nodeId]);

  useEffect(() => {
    if (!nodeId || nodeId === 'undefined') return;

    fetchLatest();
    const interval = setInterval(fetchLatest, 30_000);
    return () => clearInterval(interval);
  }, [fetchLatest, nodeId]);

  const handleInject = async () => {
    setInjecting(true);
    setResult(null);
    setError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v2/peers/inject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId, source: 'manual' }),
      });
      const data = await res.json();
      if (data.success) {
        setResult({ injected: data.injected, failed: data.failed });
        await fetchLatest();
      } else {
        setError(data.error ?? 'Injection failed');
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setInjecting(false);
    }
  };

  return (
    <div className="flex items-center gap-3 p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-input)]">
      <div className="w-8 h-8 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center flex-shrink-0">
        <Users className="w-4 h-4 text-[var(--accent-blue)]" />
      </div>

      <div className="flex-1 min-w-0">
        <div className="text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5">Peer Injection <span className="px-1.5 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></div>
        {latest ? (
          <div className="text-xs text-[var(--text-muted)]">
            Last:{' '}
            <span className="text-[var(--success)]">{timeAgo(latest.injectedAt)}</span>
            {' '}(
            <span className="text-[var(--accent-blue)]">+{latest.injectedCount} peers</span>
            {latest.failedCount > 0 && (
              <span className="text-[var(--warning)]">, {latest.failedCount} failed</span>
            )}
            )
            {' '}<span className="text-[var(--text-secondary)]">[{latest.source}]</span>
          </div>
        ) : (
          <div className="text-xs text-[var(--text-secondary)]">No injection history</div>
        )}

        {/* Result feedback */}
        {result && (
          <div className="flex items-center gap-1 text-xs text-[var(--success)] mt-0.5">
            <CheckCircle className="w-3 h-3" />
            Injected {result.injected} peers
            {result.failed > 0 && (
              <span className="text-[var(--warning)]"> ({result.failed} failed)</span>
            )}
          </div>
        )}
        {error && (
          <div className="flex items-center gap-1 text-xs text-[var(--critical)] mt-0.5">
            <AlertCircle className="w-3 h-3" />
            {error}
          </div>
        )}
      </div>

      <button
        onClick={handleInject}
        disabled={injecting}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] text-xs font-medium border border-[var(--accent-blue)]/20 transition-colors disabled:opacity-50"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${injecting ? 'animate-spin' : ''}`} />
        {injecting ? 'Injecting...' : 'Inject Peers'}
      </button>
    </div>
  );
}
