'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { Crown, RefreshCw, ShieldCheck, ShieldAlert, GitFork, Server } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import DivergenceWatchdog from '@/components/DivergenceWatchdog';
import { ErrorDisplay } from '@/components/ErrorDisplay';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';
import { ICON_CARD } from '@/lib/design-tokens';

/**
 * Fleet Consensus — Epic #474.
 *
 * Fleet-wide multi-client consensus view:
 *   - DivergenceWatchdog card (chains compared, pair summary, event history)
 *   - Multi-client heads matrix: latest reported head per (node, client) from
 *     skynet.node_client_heads, with a per-node in-sync flag
 *
 * Data comes from /api/v1/network/divergence on a 30s cadence. When the
 * client-heads table is missing (migration 155 not applied) the matrix shows
 * an inline notice instead of failing.
 */

interface ClientHead {
  clientType: string;
  clientVersion: string | null;
  blockHeight: number;
  hashPrefix: string | null;
  isSyncing: boolean;
  reportedAt: string;
}

interface ClientHeadNode {
  nodeId: string;
  nodeName: string;
  clients: ClientHead[];
  inSync: boolean | null;
}

interface ClientHeadsData {
  available: boolean;
  nodes: ClientHeadNode[];
}

const REFRESH_MS = 30_000;

function formatNumber(num: number): string {
  return num.toLocaleString();
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function InSyncBadge({ inSync }: { inSync: boolean | null }) {
  if (inSync === null) {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
        <GitFork className="w-3 h-3" /> n/a
      </span>
    );
  }
  return inSync ? (
    <span className="inline-flex items-center gap-1 text-xs text-[var(--success)]">
      <ShieldCheck className="w-3 h-3" /> in sync
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs text-[var(--critical)]">
      <ShieldAlert className="w-3 h-3" /> diverged
    </span>
  );
}

export default function FleetConsensusPage() {
  const [clientHeads, setClientHeads] = useState<ClientHeadsData | null>(null);
  const [error, setError] = useState<ApiErrorState | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const load = useCallback(async () => {
    try {
      const json = await fetchJson<{ success?: boolean; data?: { clientHeads?: ClientHeadsData } }>(
        '/api/v1/network/divergence?window=24h'
      );
      if (json?.success && json.data?.clientHeads) {
        setClientHeads(json.data.clientHeads);
        setError(null);
        setLastUpdated(new Date());
      }
    } catch (err) {
      setError(errorStateFromException(err));
    }
  }, []);

  useEffect(() => {
    load();
    const intervalId = setInterval(load, REFRESH_MS);
    return () => clearInterval(intervalId);
  }, [load]);

  const multiClientNodes = (clientHeads?.nodes ?? []).filter((n) => n.clients.length > 1);
  const divergedNodes = (clientHeads?.nodes ?? []).filter((n) => n.inSync === false);

  return (
    <DashboardLayout>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-3">
            <Crown className={`${ICON_CARD} text-[var(--accent-blue)]`} />
            Fleet Consensus
          </h1>
          <p className="text-sm text-[var(--text-muted)] mt-1">
            Multi-client head agreement across the fleet
            {lastUpdated && (
              <span className="ml-2 text-xs">· updated {lastUpdated.toLocaleTimeString()}</span>
            )}
          </p>
        </div>
        <button
          onClick={load}
          className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl text-sm text-[var(--text-primary)] transition-colors"
        >
          <RefreshCw className="w-4 h-4" />
          Refresh
        </button>
      </div>

      {/* Chains compared + divergence events */}
      <DivergenceWatchdog />

      {/* Multi-client heads matrix */}
      <div className="card-xdc overflow-hidden mb-6">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-[var(--accent-blue)]" />
            <h3 className="text-sm font-medium text-[var(--text-primary)]">
              Multi-Client Nodes
            </h3>
          </div>
          {clientHeads && clientHeads.available && (
            <div className="flex items-center gap-3 text-xs text-[var(--text-muted)]">
              <span>{multiClientNodes.length} multi-client</span>
              {divergedNodes.length > 0 && (
                <span className="text-[var(--critical)]">{divergedNodes.length} diverged</span>
              )}
            </div>
          )}
        </div>

        {!clientHeads && error && (
          <ErrorDisplay error={error} compact onRetry={load} hint="Retrying automatically." />
        )}

        {clientHeads && !clientHeads.available && (
          <p className="text-xs text-[var(--text-muted)]">
            Per-client head tracking is not enabled on this deployment yet
            (migration 155 — skynet.node_client_heads — has not been applied).
            Nodes report per-client heads via the heartbeat
            <code className="mx-1 px-1 rounded bg-[var(--bg-input)]">clients[]</code>
            payload.
          </p>
        )}

        {clientHeads?.available && clientHeads.nodes.length === 0 && (
          <p className="text-xs text-[var(--text-muted)]">
            No per-client heads reported in the last 10 minutes. Nodes running
            multiple clients can report them via the heartbeat
            <code className="mx-1 px-1 rounded bg-[var(--bg-input)]">clients[]</code>
            payload.
          </p>
        )}

        {clientHeads?.available && clientHeads.nodes.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[var(--text-muted)] border-b border-[var(--border-input)]">
                  <th className="py-2 pr-4 font-medium">Node</th>
                  <th className="py-2 pr-4 font-medium">Client</th>
                  <th className="py-2 pr-4 font-medium">Version</th>
                  <th className="py-2 pr-4 font-medium text-right">Head</th>
                  <th className="py-2 pr-4 font-medium">Hash</th>
                  <th className="py-2 pr-4 font-medium">Reported</th>
                  <th className="py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {clientHeads.nodes.map((node) =>
                  node.clients.map((c, idx) => (
                    <tr
                      key={`${node.nodeId}-${c.clientType}`}
                      className="border-b border-[var(--border-input)] last:border-0"
                    >
                      {idx === 0 && (
                        <td className="py-2 pr-4 text-[var(--text-primary)]" rowSpan={node.clients.length}>
                          {node.nodeName || node.nodeId}
                        </td>
                      )}
                      <td className="py-2 pr-4 text-[var(--text-primary)]">{c.clientType}</td>
                      <td className="py-2 pr-4 text-[var(--text-muted)]">{c.clientVersion ?? '—'}</td>
                      <td className="py-2 pr-4 text-right text-[var(--text-primary)]">
                        {formatNumber(c.blockHeight)}
                        {c.isSyncing && (
                          <span className="ml-1 text-[var(--warning)]">(syncing)</span>
                        )}
                      </td>
                      <td className="py-2 pr-4 font-mono text-[var(--text-muted)]">
                        {c.hashPrefix ?? '—'}
                      </td>
                      <td className="py-2 pr-4 text-[var(--text-muted)]">{formatTime(c.reportedAt)}</td>
                      {idx === 0 && (
                        <td className="py-2" rowSpan={node.clients.length}>
                          <InSyncBadge inSync={node.inSync} />
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
