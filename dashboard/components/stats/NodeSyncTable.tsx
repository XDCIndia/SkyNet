'use client';

import { Boxes } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { parseClient } from '@/lib/clients';
import { syncFlagsOf, syncInfoLabel, syncInfoTitle, chaindataSize } from '@/lib/stats-row';
import { formatBytes } from '@/lib/formatters';
import ClientLogo from '@/components/clients/ClientLogo';

export interface NodeSyncTableProps {
  /** This chain's nodes (the page's `filteredNodes`, already scoped to the
   *  selected chain). */
  nodes: StatsNode[];
  /** Ticking clock for chaindataSize's "reported fresh?" check. */
  nowMs: number | null;
}

/**
 * Per-node sync + chaindata-size breakdown for the single-chain view's Clients
 * section. One row per node: client, reported sync type (#1851 `syncInfoLabel`)
 * and chaindata size (`chaindataSize` — the node-reported heartbeat value when
 * fresh, else the SSH-measured datadir, same rule and helpers as the node
 * table's Sync column). Sorted by size desc (unknown last), then name. The
 * fleet ('all') view keeps the aggregate Client × Chain matrix instead.
 */
export default function NodeSyncTable({ nodes, nowMs }: NodeSyncTableProps) {
  if (nodes.length === 0) return null;

  const rows = [...nodes].sort((a, b) => {
    const sa = chaindataSize(a, nowMs)?.bytes ?? -1;
    const sb = chaindataSize(b, nowMs)?.bytes ?? -1;
    if (sb !== sa) return sb - sa;
    return (a.name ?? '').localeCompare(b.name ?? '');
  });

  return (
    <section aria-label="Node sync and size" className="card-xdc">
      <div className="flex items-center gap-2 mb-3">
        <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
        <h2 className="text-base font-medium text-[var(--text-primary)]">Clients</h2>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm tracking-[-0.15px] border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] text-xs text-[var(--text-secondary)]">
              <th scope="col" className="px-3 py-2 text-left font-medium">Node</th>
              <th scope="col" className="px-3 py-2 text-left font-medium">Client</th>
              <th scope="col" className="px-3 py-2 text-left font-medium">Sync</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Chaindata</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {rows.map((n, i) => {
              const pc = parseClient(n.clientType, n.clientVersion);
              const flags = syncFlagsOf(n);
              const sync = syncInfoLabel(flags);
              const cd = chaindataSize(n, nowMs);
              return (
                <tr key={`${n.chainId}:${n.name ?? ''}:${i}`}>
                  <th
                    scope="row"
                    className="px-3 py-1.5 text-left font-normal text-[var(--text-primary)] max-w-[22ch] truncate"
                    title={n.name ?? undefined}
                  >
                    {n.name ?? '—'}
                  </th>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5">
                      <ClientLogo clientKey={pc.key} name={pc.name} />
                      <span className="text-[var(--text-secondary)]">{pc.name}</span>
                    </span>
                  </td>
                  <td className="px-3 py-1.5 font-mono-nums text-xs whitespace-nowrap">
                    <span
                      title={syncInfoTitle(flags)}
                      className={sync ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]'}
                    >
                      {sync ?? '—'}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono-nums text-xs whitespace-nowrap">
                    {cd ? (
                      <span
                        title={`${cd.source === 'reported' ? 'Reported by node (ethstats heartbeat)' : 'Measured by SkyNet (whole datadir)'}${cd.at ? ` ${cd.at}` : ''}`}
                        className="text-[var(--text-secondary)]"
                      >
                        {formatBytes(cd.bytes, 1)}{' '}
                        <span className="text-[var(--text-tertiary)]">· {cd.source === 'reported' ? 'reported' : 'measured'}</span>
                      </span>
                    ) : (
                      <span className="text-[var(--text-tertiary)]" title="Chaindata size not available">
                        —
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
