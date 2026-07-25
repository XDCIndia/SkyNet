'use client';

import { Fragment } from 'react';
import { parseClient } from '@/lib/clients';
import type { LocalnetNode, LocalnetNodeStatus, LocalnetRole } from './types';

export interface LocalnetNodeTableProps {
  nodes: LocalnetNode[];
  /** Shared network tip — all these nodes are on the SAME local chain. */
  tip: number | null;
}

const SECTIONS: Array<{ role: LocalnetRole; title: string }> = [
  { role: 'sealer', title: 'Sealers (run.sh)' },
  { role: 'mixed', title: 'Mixed follower' },
  { role: 'join', title: 'Join clients (join.sh)' },
];

const COLUMNS = [
  'Node',
  'Client',
  'Port',
  'Block',
  'Behind',
  'Peers',
  'Syncing',
  'ChainId',
  'Status',
] as const;

/** Glyph + word — status is never conveyed by color alone. */
function StatusCell({ status }: { status: LocalnetNodeStatus }) {
  switch (status) {
    case 'RUNNING':
      return <span className="text-[var(--success)]">● RUNNING</span>;
    case 'SYNCING':
      return <span className="text-[var(--warning)]">◐ SYNCING</span>;
    case 'STUCK':
      return <span className="text-[var(--warning)]">▲ STUCK</span>;
    case 'WRONG_NET':
      return <span className="text-[var(--critical)]">⚠ WRONG_NET</span>;
    case 'DOWN':
      return <span className="text-[var(--text-tertiary)]">✕ DOWN</span>;
  }
}

export default function LocalnetNodeTable({ nodes, tip }: LocalnetNodeTableProps) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px] tracking-[-0.15px]">
        <caption className="sr-only">
          Local test network nodes — block, peers, sync state and health per node
        </caption>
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
          {SECTIONS.map(({ role, title }) => {
            const group = nodes.filter(n => n.role === role);
            if (group.length === 0) return null;
            return (
              <Fragment key={role}>
                <tr className="bg-[var(--bg-hover)]/40">
                  <th
                    scope="colgroup"
                    colSpan={COLUMNS.length}
                    className="px-3 py-1.5 text-left text-[12px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]"
                  >
                    {title}
                  </th>
                </tr>
                {group.map(node => {
                  const behind =
                    tip != null && node.blockNumber != null && node.status !== 'WRONG_NET'
                      ? Math.max(0, tip - node.blockNumber)
                      : null;
                  return (
                    <tr key={node.name} className="hover:bg-[var(--bg-hover)] transition-colors">
                      <td className="px-3 py-1.5 text-[14px] font-medium text-[var(--text-primary)] whitespace-nowrap">
                        {node.name}
                      </td>
                      <td
                        className="px-3 py-1.5 whitespace-nowrap"
                        title={node.clientVersion ?? node.client}
                      >
                        {(() => {
                          const c = parseClient(node.clientVersion, node.client);
                          return (
                            <>
                              <span className="text-[13px] font-medium text-[var(--text-primary)]">
                                {c.name}
                              </span>
                              {c.version && (
                                <span className="block text-[11px] font-mono text-[var(--text-tertiary)] max-w-[180px] truncate">
                                  {c.version}
                                </span>
                              )}
                            </>
                          );
                        })()}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[13px] text-[var(--text-secondary)] tabular-nums">
                        {node.port}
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
                      <td className="px-3 py-1.5">
                        {node.status === 'DOWN' ? (
                          <span className="text-[var(--text-tertiary)]">—</span>
                        ) : node.syncing ? (
                          <span className="text-[var(--warning)]">Yes</span>
                        ) : (
                          <span className="text-[var(--text-tertiary)]">No</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 tabular-nums">{node.chainId ?? '—'}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        <StatusCell status={node.status} />
                      </td>
                    </tr>
                  );
                })}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
