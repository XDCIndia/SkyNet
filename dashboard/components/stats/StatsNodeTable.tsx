'use client';

import { useMemo } from 'react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { parseClient } from '@/lib/clients';

export interface StatsNodeTableProps {
  nodes: StatsNode[];
  bestBlock: number | null;
  /** Per-chain tip. When present, Behind is measured against the tip of each
   *  node's OWN chain (falls back to `bestBlock` for chains without one). */
  bestBlockByChain?: Record<number, number>;
}

const NETWORK_LABELS: Record<number, string> = {
  50: 'XDC Mainnet',
  51: 'XDC Apothem',
  5151: 'XDC Devnet',
};

function networkLabel(node: StatsNode): string {
  if (node.chainId == null) return node.network ?? '—';
  return NETWORK_LABELS[node.chainId] ?? `Network ${node.chainId}`;
}

function truncateAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

const COLUMNS = [
  '#',
  'Node',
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

export default function StatsNodeTable({ nodes, bestBlock, bestBlockByChain }: StatsNodeTableProps) {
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
            // Behind is per-network: the tip of the node's own chain, not a
            // cross-chain global max (falls back to bestBlock when unknown).
            const chainBest =
              node.chainId != null && bestBlockByChain?.[node.chainId] != null
                ? bestBlockByChain[node.chainId]
                : bestBlock;
            const behind =
              chainBest != null && node.blockNumber != null
                ? Math.max(0, chainBest - node.blockNumber)
                : null;
            return (
              <tr key={`${node.name}-${idx}`} className="hover:bg-[var(--bg-hover)] transition-colors">
                <td className="px-3 py-1.5 text-[var(--text-tertiary)] tabular-nums">{idx + 1}</td>
                <td
                  className="px-3 py-1.5 text-[14px] font-medium text-[var(--text-primary)] max-w-[220px] truncate"
                  title={node.name}
                >
                  {node.name}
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
                <td className="px-3 py-1.5 tabular-nums">
                  {node.blockNumber != null ? node.blockNumber.toLocaleString() : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums">
                  {behind == null ? (
                    <span className="text-[var(--text-tertiary)]">—</span>
                  ) : behind === 0 ? (
                    <span className="text-[var(--success)]">0</span>
                  ) : (
                    <span className={behind > 100 ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}>
                      -{behind.toLocaleString()}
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
                  {node.propagationMs != null ? `${node.propagationMs}ms` : '—'}
                </td>
                <td className="px-3 py-1.5 tabular-nums text-[var(--text-tertiary)]">
                  {node.uptimePercent != null ? `${node.uptimePercent}%` : '—'}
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
