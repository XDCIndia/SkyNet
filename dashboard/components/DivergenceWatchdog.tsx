'use client';

import React, { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { GitFork, ShieldCheck, ShieldAlert, RefreshCw } from 'lucide-react';
import { ErrorDisplay } from './ErrorDisplay';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';

/**
 * DivergenceWatchdog — Epic #474 visibility layer.
 *
 * Renders the fleet-wide multi-client divergence state from
 * /api/v1/network/divergence (fed by BlockHashDivergenceDetector /
 * DivergenceResolver in services/background-jobs.ts):
 *   - chains compared (per client type, latest reported head)
 *   - current divergence status per chain + fleet-wide
 *   - event history table with resolution state
 *
 * Self-fetching on a 30s cadence; renders nothing until data arrives and
 * degrades silently when the endpoint is unreachable. When the events table
 * is missing (migrations 006/116 not applied) it shows an inline notice but
 * still renders the live chain comparison.
 */

interface ChainNode {
  nodeId: string;
  nodeName: string;
  blockHeight: number;
  hashPrefix: string | null;
}

interface ChainSummary {
  clientType: string;
  nodeCount: number;
  latestBlockHeight: number;
  headHashPrefix: string | null;
  nodes: ChainNode[];
}

interface DivergenceEvent {
  id: number;
  blockHeight: number;
  nodeA: { id: string; name: string | null; clientType: string; hashPrefix: string | null };
  nodeB: { id: string; name: string | null; clientType: string; hashPrefix: string | null };
  detectedAt: string;
  resolvedAt: string | null;
  state: 'active' | 'resolved';
}

interface DivergenceData {
  available: boolean;
  status: 'in_sync' | 'diverged' | 'unknown';
  chains: ChainSummary[];
  pairSummary: Array<{
    clientA: string;
    clientB: string;
    active: number;
    recent: number;
    lastDetectedAt: string | null;
  }>;
  events: DivergenceEvent[];
  summary: { chainsCompared: number; activeEvents: number; recentEvents: number };
}

const REFRESH_MS = 30_000;

function formatNumber(num: number): string {
  return num.toLocaleString();
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

const STATUS_META = {
  in_sync: { label: 'In sync', color: 'var(--success)', Icon: ShieldCheck },
  diverged: { label: 'Diverged', color: 'var(--critical)', Icon: ShieldAlert },
  unknown: { label: 'Unknown', color: 'var(--text-muted)', Icon: GitFork },
} as const;

export default function DivergenceWatchdog() {
  const [data, setData] = useState<DivergenceData | null>(null);
  const [error, setError] = useState<ApiErrorState | null>(null);

  const load = useCallback(async () => {
    try {
      const json = await fetchJson<{ success?: boolean; data?: DivergenceData }>(
        '/api/v1/network/divergence?window=24h'
      );
      if (json?.success && json.data) {
        setData(json.data);
        setError(null);
      }
    } catch (err) {
      // Section is supplementary — keep last known state on refresh failure,
      // but surface a classified error when nothing has loaded yet (#160).
      setError(errorStateFromException(err));
    }
  }, []);

  useEffect(() => {
    load();
    const intervalId = setInterval(load, REFRESH_MS);
    return () => clearInterval(intervalId);
  }, [load]);

  if (!data) {
    // First load failed — show a recovery card instead of vanishing (#160).
    if (error) {
      return (
        <div className="mb-6">
          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-2">
              <GitFork className="w-4 h-4 text-[var(--accent-blue)]" />
              <h3 className="text-sm font-medium text-[var(--text-primary)]">
                Multi-Client Divergence Watchdog
              </h3>
            </div>
            <ErrorDisplay error={error} compact onRetry={load} hint="Retrying automatically." />
          </div>
        </div>
      );
    }
    return null;
  }

  const meta = STATUS_META[data.status] ?? STATUS_META.unknown;

  return (
    <div className="mb-6">
      <div className="card-xdc overflow-hidden">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <GitFork className="w-4 h-4 text-[var(--accent-blue)]" />
            <h3 className="text-sm font-medium text-[var(--text-primary)]">
              Multi-Client Divergence Watchdog
            </h3>
          </div>
          <div className="flex items-center gap-3">
            <Link
              href="/network/consensus"
              className="text-xs text-[var(--accent-blue)] hover:underline"
            >
              Fleet consensus →
            </Link>
            <span
              className="flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full"
              style={{ color: meta.color, backgroundColor: `color-mix(in srgb, ${meta.color} 12%, transparent)` }}
            >
              <meta.Icon className="w-3 h-3" />
              {meta.label}
            </span>
            <button
              onClick={load}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
              title="Refresh"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {!data.available && (
          <p className="text-xs text-[var(--warning)] mb-3">
            Divergence event storage not initialized yet — apply migration 116 to start recording
            detector events. Live chain comparison below still works.
          </p>
        )}

        {/* Chains compared — one card per client type */}
        {data.chains.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)] mb-4">
            No nodes reporting block hashes right now — comparison unavailable.
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            {data.chains.map((chain) => (
              <div
                key={chain.clientType}
                className="rounded-xl border border-[var(--border-subtle)] p-3 bg-[var(--bg-hover)]"
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-medium text-[var(--text-primary)] capitalize">
                    {chain.clientType}
                  </span>
                  <span className="text-xs text-[var(--text-muted)]">
                    {chain.nodeCount} node{chain.nodeCount === 1 ? '' : 's'}
                  </span>
                </div>
                <p className="text-xs font-mono text-[var(--accent-blue)]">
                  #{formatNumber(chain.latestBlockHeight)}
                </p>
                <p className="text-xs font-mono text-[var(--text-muted)] break-all">
                  {chain.headHashPrefix ?? '—'}
                </p>
              </div>
            ))}
          </div>
        )}

        {/* Per-client-pair summary */}
        {data.pairSummary.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-4">
            {data.pairSummary.map((p) => (
              <span
                key={`${p.clientA}↔${p.clientB}`}
                className="text-xs px-2 py-1 rounded-xl border border-[var(--border-subtle)]"
                style={p.active > 0
                  ? { color: 'var(--critical)', backgroundColor: 'rgba(239,68,68,0.08)' }
                  : { color: 'var(--text-muted)' }}
                title={`Last detected: ${formatTime(p.lastDetectedAt)}`}
              >
                {p.clientA} ↔ {p.clientB}: {p.active} active / {p.recent} in 24h
              </span>
            ))}
          </div>
        )}

        {/* Event history */}
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Block</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Node A</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Hash A</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Node B</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Hash B</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Detected</th>
                <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">State</th>
              </tr>
            </thead>
            <tbody>
              {data.events.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-4 px-2 text-xs text-[var(--text-muted)] text-center">
                    No divergence events recorded in the last 24 hours.
                  </td>
                </tr>
              ) : (
                data.events.map((ev) => (
                  <tr key={ev.id} className="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors">
                    <td className="py-2.5 px-2">
                      <span className="text-xs font-mono text-[var(--accent-blue)]">
                        {formatNumber(ev.blockHeight)}
                      </span>
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="text-xs text-[var(--text-primary)]">{ev.nodeA.name ?? ev.nodeA.id}</span>
                      <span className="text-xs text-[var(--text-muted)] ml-1 capitalize">({ev.nodeA.clientType})</span>
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="text-xs font-mono text-[var(--text-secondary)]">{ev.nodeA.hashPrefix ?? '—'}</span>
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="text-xs text-[var(--text-primary)]">{ev.nodeB.name ?? ev.nodeB.id}</span>
                      <span className="text-xs text-[var(--text-muted)] ml-1 capitalize">({ev.nodeB.clientType})</span>
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="text-xs font-mono text-[var(--text-secondary)]">{ev.nodeB.hashPrefix ?? '—'}</span>
                    </td>
                    <td className="py-2.5 px-2">
                      <span className="text-xs text-[var(--text-muted)]">{formatTime(ev.detectedAt)}</span>
                    </td>
                    <td className="py-2.5 px-2">
                      {ev.state === 'active' ? (
                        <span className="text-xs font-medium px-2 py-0.5 rounded-full text-[var(--critical)] bg-[var(--critical)]/10">
                          active
                        </span>
                      ) : (
                        <span
                          className="text-xs font-medium px-2 py-0.5 rounded-full text-[var(--success)] bg-[var(--success)]/10"
                          title={`Resolved: ${formatTime(ev.resolvedAt)}`}
                        >
                          resolved
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
