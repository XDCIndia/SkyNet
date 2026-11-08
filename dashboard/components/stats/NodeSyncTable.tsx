'use client';

import { Boxes } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { buildClientSyncMatrix, type SyncMatrixCell } from '@/lib/stats-row';
import { formatBytes } from '@/lib/formatters';
import ClientLogo from '@/components/clients/ClientLogo';
import {
  mintNodeType,
  mintStatusFor,
  MINT_STATUS_META,
  MINT_SUPPORT_AS_OF,
  MINT_SUPPORT_CHAIN_ID,
  MINT_SUPPORT_SOURCE,
  type MintStatus,
} from '@/lib/client-mint-support';

export interface NodeSyncTableProps {
  /** This chain's nodes (the page's `filteredNodes`, scoped to the selected chain). */
  nodes: StatsNode[];
  /** Ticking clock for chaindataSize's "reported fresh?" check. */
  nowMs: number | null;
  /** Selected chain id (null for the 'all' fleet view). Enables the net2040
   *  minting overlay when it is the net2040 chain. */
  chainId?: number | null;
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
 *
 * On net2040 (the multi-client consensus test chain) each data cell also carries
 * a curated MINTING mark — whether a seat of that client+node-type produces
 * blocks (●), follows at tip (○), is in development (◐) or paused (◌) — mirroring
 * go-ethereum tracker #1946. Source + semantics live in lib/client-mint-support.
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

function Cell({ cell, emphasis = false, mint }: { cell: SyncMatrixCell; emphasis?: boolean; mint?: MintStatus }) {
  if (cell.count === 0) {
    return (
      <span className="text-[var(--text-tertiary)]" aria-label="0 nodes">
        ·
      </span>
    );
  }
  const m = mint ? MINT_STATUS_META[mint] : null;
  return (
    <span title={cellTitle(cell)}>
      <span className={`flex items-center justify-end gap-1 text-[var(--text-primary)] ${emphasis ? 'font-medium' : ''}`}>
        {m && (
          <span
            className={`text-xs leading-none ${m.cls}`}
            title={`${m.label} (curated from go-ethereum #1946)`}
            aria-label={m.label}
          >
            {m.glyph}
          </span>
        )}
        <span>
          {cell.count}
          <span className="sr-only"> nodes</span>
        </span>
      </span>
      <SizeLine cell={cell} />
    </span>
  );
}

export default function NodeSyncTable({ nodes, nowMs, chainId = null }: NodeSyncTableProps) {
  if (nodes.length === 0) return null;
  const matrix = buildClientSyncMatrix(nodes, nowMs);
  if (matrix.rows.length === 0) return null;

  // net2040-only: curated client × node-type minting overlay (mirrors #1946).
  const showMint = chainId === MINT_SUPPORT_CHAIN_ID;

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
                {row.cells.map((cell, ci) => {
                  const col = matrix.columns[ci]!;
                  const mint =
                    showMint && !col.unreported
                      ? mintStatusFor(chainId, row.key, mintNodeType(col.flags))
                      : undefined;
                  return (
                    <td key={col.key} className={td}>
                      <Cell cell={cell} mint={mint} />
                    </td>
                  );
                })}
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

      {showMint && (
        <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-tertiary)]">
          <span className="text-[var(--text-secondary)]">Minting (net2040):</span>
          {(['mint', 'follower', 'wip', 'paused'] as MintStatus[]).map((s) => (
            <span key={s} className="inline-flex items-center gap-1">
              <span className={MINT_STATUS_META[s].cls} aria-hidden="true">
                {MINT_STATUS_META[s].glyph}
              </span>
              {MINT_STATUS_META[s].label}
            </span>
          ))}
          <a
            href={MINT_SUPPORT_SOURCE}
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-[var(--text-secondary)]"
          >
            curated from #1946 · {MINT_SUPPORT_AS_OF}
          </a>
        </p>
      )}
    </section>
  );
}
