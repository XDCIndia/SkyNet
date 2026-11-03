'use client';

import { Boxes } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { buildClientSyncMatrix, type SyncMatrixCell } from '@/lib/stats-row';
import { formatBytes } from '@/lib/formatters';
import ClientLogo from '@/components/clients/ClientLogo';

export interface NodeSyncTableProps {
  /** This chain's nodes (the page's `filteredNodes`, scoped to the selected chain). */
  nodes: StatsNode[];
  /** Ticking clock for chaindataSize's "reported fresh?" check. */
  nowMs: number | null;
}

/**
 * Client × sync matrix for the single-chain Clients section. Rows are client
 * implementations, columns are the sync configurations present on the chain
 * (`snap · path`, `full · archive · hash`, …, plus Unreported), and each cell
 * is node count over summed chaindata size. Row/column/corner "All" totals make
 * "which client runs which sync mode, and how heavy" readable at a glance; the
 * per-node names + sizes live in each cell's tooltip. All aggregation is in
 * `buildClientSyncMatrix` (lib/stats-row.ts), reusing the node table's own
 * parseClient / syncInfoLabel / chaindataSize rules. The fleet ('all') view
 * keeps the aggregate Client × Chain matrix instead.
 */
function cellTitle(cell: SyncMatrixCell): string | undefined {
  if (cell.count === 0) return undefined;
  return cell.members
    .map((m) => (m.bytes != null ? `${m.name} (${formatBytes(m.bytes, 1)})` : m.name))
    .join(', ');
}

function SizeLine({ cell }: { cell: SyncMatrixCell }) {
  if (cell.sized === 0) {
    return (
      <span className="block text-xs text-[var(--text-tertiary)]" aria-label="chaindata size unknown">
        —
      </span>
    );
  }
  const partial = cell.sized < cell.count;
  const size = formatBytes(cell.bytes, 1);
  return (
    <span
      className="block text-xs text-[var(--text-tertiary)]"
      title={partial ? `${cell.sized} of ${cell.count} nodes sized` : undefined}
      aria-label={
        partial ? `chaindata at least ${size}, ${cell.sized} of ${cell.count} nodes sized` : `chaindata ${size}`
      }
    >
      {partial ? '≥ ' : ''}
      {size}
    </span>
  );
}

function Cell({ cell, emphasis = false }: { cell: SyncMatrixCell; emphasis?: boolean }) {
  if (cell.count === 0) {
    return (
      <span className="text-[var(--text-tertiary)]" aria-label="0 nodes">
        ·
      </span>
    );
  }
  return (
    <span title={cellTitle(cell)}>
      <span className={`block text-[var(--text-primary)] ${emphasis ? 'font-medium' : ''}`}>
        {cell.count}
        <span className="sr-only"> nodes</span>
      </span>
      <SizeLine cell={cell} />
    </span>
  );
}

export default function NodeSyncTable({ nodes, nowMs }: NodeSyncTableProps) {
  if (nodes.length === 0) return null;
  const matrix = buildClientSyncMatrix(nodes, nowMs);
  if (matrix.rows.length === 0) return null;

  const numericTh = 'px-3 py-2 text-right text-xs font-medium whitespace-nowrap';
  const td = 'px-3 py-1.5 text-right font-mono-nums whitespace-nowrap align-top';

  return (
    <section aria-label="Client sync matrix" className="card-xdc">
      <div className="flex items-center gap-2 mb-3">
        <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
        <h2 className="text-base font-medium text-[var(--text-primary)]">Clients</h2>
      </div>

      <div className="overflow-x-auto">
        <table className="text-sm tracking-[-0.15px] border-collapse">
          <caption className="sr-only">
            Node count and total chaindata size per client implementation per sync configuration on this chain. Rows
            are clients sorted by node count; columns are sync configurations; the Unreported column holds nodes that
            did not report sync flags. A ≥ prefix means some nodes in that group have no known size.
          </caption>
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th scope="col" className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap">
                Client
              </th>
              {matrix.columns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  title={col.unreported ? 'No sync flags reported (old client)' : undefined}
                  className={`${numericTh} ${col.unreported ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]'}`}
                >
                  {col.label}
                </th>
              ))}
              <th scope="col" className={`${numericTh} text-[var(--text-secondary)]`}>
                All
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {matrix.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className="px-3 py-1.5 text-left font-normal whitespace-nowrap align-top">
                  <span className="inline-flex items-center gap-2">
                    <ClientLogo clientKey={row.key} name={row.name} />
                    <span className="text-[var(--text-primary)]">{row.name}</span>
                  </span>
                </th>
                {row.cells.map((cell, ci) => (
                  <td key={matrix.columns[ci]!.key} className={td}>
                    <Cell cell={cell} />
                  </td>
                ))}
                <td className={td}>
                  <Cell cell={row.total} emphasis />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-[var(--border-subtle)]">
              <th scope="row" className="px-3 py-1.5 text-left font-medium text-[var(--text-secondary)] whitespace-nowrap align-top">
                All
              </th>
              {matrix.footer.cells.map((cell, ci) => (
                <td key={matrix.columns[ci]!.key} className={td}>
                  <Cell cell={cell} emphasis />
                </td>
              ))}
              <td className={td}>
                <Cell cell={matrix.footer.total} emphasis />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
