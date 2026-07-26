'use client';

import { useMemo } from 'react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { parseClient } from '@/lib/clients';

export interface StatsNodeTableProps {
  nodes: StatsNode[];
  /** Per-chainId best block; 'behind' is measured against the node's own chain. */
  bestBlocks: Record<number, number>;
}

function networkLabel(node: StatsNode): string {
  // Per operator request: the Network column shows the bare chain id only.
  return node.chainId != null ? String(node.chainId) : '—';
}

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

const COLUMNS = [
  '#',
  'Node',
  'Role',
  'Client',
  'Network',
  'IP',
  'Block',
  'Behind',
  'Peers',
  'Pending',
  'Miner',
  'Latency',
  'Propagation',
  'Uptime',
  'Status',
  'Last Committed',
] as const;

export default function StatsNodeTable({ nodes, bestBlocks }: StatsNodeTableProps) {
  // Default sort: blockNumber descending, nulls last.
  const sorted = useMemo(
    () =>
      [...nodes].sort((a, b) => {
        if (a.blockNumber == null && b.blockNumber == null) return 0;
        if (a.blockNumber == null) return 1;
        if (b.blockNumber == null) return -1;
        return b.blockNumber - a.blockNumber;
      }),
    [nodes]
  );

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px] tracking-[-0.15px]">
        <caption className="sr-only">Network nodes — block, peer, latency and consensus status per node</caption>
        <thead className="sticky top-0 bg-[var(--bg-header)] z-10">
          <tr className="border-b border-[var(--border-subtle)]">
            {COLUMNS.map(h => (
              <th
                key={h}
                scope="col"
                className="px-3 py-2 text-left text-[12px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {sorted.length === 0 && (
            <tr>
              <td colSpan={COLUMNS.length} className="px-4 py-8 text-center text-[var(--text-tertiary)]">
                No nodes reporting
              </td>
            </tr>
          )}
          {sorted.map((node, idx) => {
            const chainBest = node.chainId != null ? bestBlocks[node.chainId] : undefined;
            const behind =
              chainBest != null && node.blockNumber != null
                ? Math.max(0, chainBest - node.blockNumber)
                : null;
            return (
              <tr key={`${node.name}-${node.ip ?? idx}`} className="hover:bg-[var(--bg-hover)] transition-colors">
                <td className="px-3 py-1.5 text-[var(--text-tertiary)] tabular-nums">{idx + 1}</td>
                <td
                  className="px-3 py-1.5 text-[14px] font-medium text-[var(--text-primary)] max-w-[220px] truncate"
                  title={node.name}
                >
                  {node.name}
                </td>
                <td className="px-3 py-1.5 whitespace-nowrap">
                  {node.mining ? (
                    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[12px] font-medium bg-[var(--success)]/15 text-[var(--success)]">
                      Miner
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[12px] font-medium bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
                      Follower
                    </span>
                  )}
                </td>
                <td
                  className="px-3 py-1.5 whitespace-nowrap"
                  title={node.clientVersion ?? node.clientType ?? undefined}
                >
                  {(() => {
                    const c = parseClient(node.clientVersion, node.clientType);
                    return (
                      <>
                        <span className="text-[13px] font-medium text-[var(--text-primary)]">
                          {c.name}
                        </span>
                        {c.version && (
                          <span className="block text-[11px] font-mono text-[var(--text-tertiary)] max-w-[160px] truncate">
                            {c.version}
                          </span>
                        )}
                      </>
                    );
                  })()}
                </td>
                <td className="px-3 py-1.5 text-[var(--text-secondary)] whitespace-nowrap">
                  {networkLabel(node)}
                </td>
                <td className="px-3 py-1.5 font-mono text-[13px] text-[var(--text-secondary)] whitespace-nowrap">
                  {node.ip ?? '—'}
                </td>
                <td
                  className="px-3 py-1.5 tabular-nums"
                  title={node.blockHash ? `Self-reported tip: ${node.blockHash}` : undefined}
                >
                  {node.blockNumber != null ? node.blockNumber.toLocaleString() : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums">
                  {behind == null ? (
                    <span className="text-[var(--text-tertiary)]">—</span>
                  ) : behind === 0 ? (
                    <span className="text-[var(--success)]">0</span>
                  ) : (
                    <span className={behind > 100 ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}>
                      {behind.toLocaleString()}
                    </span>
                  )}
                </td>
                <td className="px-3 py-1.5 tabular-nums">{node.peers ?? '—'}</td>
                <td className="px-3 py-1.5 tabular-nums">{node.pending ?? '—'}</td>
                <td
                  className="px-3 py-1.5 font-mono text-[13px] text-[var(--text-secondary)] whitespace-nowrap"
                  title={node.coinbase ?? undefined}
                >
                  {node.coinbase ? truncateAddress(node.coinbase) : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums text-[var(--text-tertiary)]">
                  {node.latencyMs != null ? `${node.latencyMs}ms` : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums text-[var(--text-tertiary)]">
                  {node.propagationMs != null
                    ? node.propagationMs > 60000
                      ? '>60s' // beyond the view's plausibility bound — don't render raw hours
                      : `${(Math.max(0, node.propagationMs) / 1000).toFixed(1)}s`
                    : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums text-[var(--text-tertiary)]">
                  {/* #609: self-reported uptime is meaningless on a dead node
                      (live fleet read 100% on ○ Offline rows) — show — instead */}
                  {node.active && node.uptimePercent != null ? `${node.uptimePercent}%` : '—'}
                </td>
                <td className="px-3 py-1.5 whitespace-nowrap">
                  {!node.active ? (
                    <span className="text-[var(--critical)]">○ Offline</span>
                  ) : node.syncing ? (
                    <span className="text-[var(--warning)]">◐ Syncing</span>
                  ) : (
                    <span className="text-[var(--success)]">● Active</span>
                  )}
                </td>
                <td className="px-3 py-1.5 tabular-nums whitespace-nowrap">
                  {node.lastCommitted && node.lastCommitted.number != null ? (
                    <>
                      #{node.lastCommitted.number.toLocaleString()}{' '}
                      <span className="text-[var(--text-tertiary)]">
                        r{node.lastCommitted.round ?? '—'}
                      </span>
                    </>
                  ) : (
                    <span className="text-[var(--text-tertiary)]">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
