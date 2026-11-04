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
 * (`snap · path`, `full · archive · hash`, …, plus Unreported). Each DATA cell
 * carries two pre-attentive marks so the pattern reads at a glance: a
 * left-anchored bar whose length is node COUNT relative to the largest group
 * (blue; neutral grey for Unreported), and a thin hairline whose length is the
 * group's known CHAINDATA SIZE relative to the heaviest group. The exact digit
 * and byte figure sit on top; per-node names + sizes are in each cell's tooltip.
 * Totals (All row/column/corner) are text-only — the absence of marks sets them
 * apart. Aggregation lives in `buildClientSyncMatrix` (lib/stats-row.ts); the
 * fleet ('all') view keeps the aggregate Client × Chain matrix instead.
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

/** A data cell: proportional count bar + size hairline (both aria-hidden),
 *  with the exact count/size on top. `maxCount`/`maxBytes` are the global
 *  scale over data cells so rows and columns stay comparable. */
function DataCell({
  cell,
  maxCount,
  maxBytes,
  neutral,
}: {
  cell: SyncMatrixCell;
  maxCount: number;
  maxBytes: number;
  neutral: boolean;
}) {
  if (cell.count === 0) {
    return (
      <span className="text-[var(--text-tertiary)]" aria-label="0 nodes">
        ·
      </span>
    );
  }
  const countPct = maxCount > 0 ? (cell.count / maxCount) * 100 : 0;
  const bytesPct = cell.sized > 0 && maxBytes > 0 ? (cell.bytes / maxBytes) * 100 : 0;
  return (
    <>
      {/* count bar — length is the primary glanceable signal */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-1 h-5 rounded-sm"
        style={{
          width: `max(3px, ${countPct}%)`,
          // A clearly-visible tint of the real accent — NOT --accent-blue-glow,
          // which is an 8-15% alpha "glow" token and renders near-invisible.
          background: neutral
            ? 'color-mix(in srgb, var(--text-tertiary) 28%, transparent)'
            : 'color-mix(in srgb, var(--accent-blue) 28%, transparent)',
        }}
      />
      {/* chaindata-size hairline (known bytes only; honest underestimate when partial) */}
      {bytesPct > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-0 bottom-1 h-[3px] rounded-full opacity-80"
          style={{ width: `${bytesPct}%`, background: 'var(--text-tertiary)' }}
        />
      )}
      <span className="relative z-10 block" title={cellTitle(cell)}>
        <span className="block text-[var(--text-primary)]">
          {cell.count}
          <span className="sr-only"> nodes</span>
        </span>
        <SizeLine cell={cell} />
      </span>
    </>
  );
}

/** A totals cell: text only (no marks), medium weight. */
function TotalCell({ cell }: { cell: SyncMatrixCell }) {
  if (cell.count === 0) {
    return (
      <span className="text-[var(--text-tertiary)]" aria-label="0 nodes">
        ·
      </span>
    );
  }
  return (
    <span title={cellTitle(cell)}>
      <span className="block font-medium text-[var(--text-primary)]">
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

  // Global scale over DATA cells only (never totals), so row-vs-row and
  // column-vs-column bar lengths are directly comparable.
  let maxCount = 1;
  let maxBytes = 1;
  for (const row of matrix.rows) {
    for (const cell of row.cells) {
      if (cell.count > maxCount) maxCount = cell.count;
      if (cell.sized > 0 && cell.bytes > maxBytes) maxBytes = cell.bytes;
    }
  }

  const dataTd = 'relative w-28 overflow-hidden px-3 py-1.5 text-right font-mono-nums align-top';
  const totalTd = 'px-3 py-1.5 text-right font-mono-nums align-top border-l border-[var(--border-subtle)]';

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
            did not report sync flags. Bar length is proportional to node count relative to the largest group; the thin
            line is proportional to known chaindata size. A ≥ prefix means some nodes in that group have no known size.
          </caption>
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th scope="col" className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap">
                Client
              </th>
              {matrix.columns.map((col) => {
                const [mode, ...rest] = col.label.split(' · ');
                const sub = rest.join(' · ');
                return (
                  <th
                    key={col.key}
                    scope="col"
                    title={col.unreported ? 'No sync flags reported (old client)' : undefined}
                    className={`px-3 py-2 text-right whitespace-nowrap align-bottom ${
                      col.unreported ? 'border-l border-[var(--border-subtle)]' : ''
                    }`}
                  >
                    <span className={`block text-xs font-medium ${col.unreported ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]'}`}>
                      {mode}
                      {col.unreported && <span className="sr-only"> — no sync flags reported</span>}
                    </span>
                    {sub && <span className="block text-[11px] font-normal text-[var(--text-tertiary)]">{sub}</span>}
                  </th>
                );
              })}
              <th scope="col" className="px-3 py-2 text-right text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap align-bottom border-l border-[var(--border-subtle)]">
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
                  <td key={matrix.columns[ci]!.key} className={dataTd}>
                    <DataCell cell={cell} maxCount={maxCount} maxBytes={maxBytes} neutral={!!matrix.columns[ci]!.unreported} />
                  </td>
                ))}
                <td className={totalTd}>
                  <TotalCell cell={row.total} />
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
                <td
                  key={matrix.columns[ci]!.key}
                  className={`px-3 py-1.5 text-right font-mono-nums align-top ${matrix.columns[ci]!.unreported ? 'border-l border-[var(--border-subtle)]' : ''}`}
                >
                  <TotalCell cell={cell} />
                </td>
              ))}
              <td className={totalTd}>
                <TotalCell cell={matrix.footer.total} />
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
