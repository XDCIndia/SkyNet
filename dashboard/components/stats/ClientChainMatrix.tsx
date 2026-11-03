'use client';

import { useMemo } from 'react';
import { Boxes, Clock, CircleOff, Check, TriangleAlert } from 'lucide-react';
import {
  buildClientChainMatrix,
  type ClientChainMatrixCell,
  type ClientChainMatrixEntry,
} from '@/lib/client-chain-matrix';
import { chainLabel } from '@/lib/chains';
import ClientLogo from '@/components/clients/ClientLogo';

export interface ClientChainMatrixProps {
  /** Fleet-wide node entries (every fresh chain, not scoped to the page's
   *  `selected` chain) — the matrix is a fleet-level artifact, replacing the
   *  old per-chain ClientDiversity panel rather than following the chain
   *  selector (#925 step 5). */
  entries: ClientChainMatrixEntry[];
  /** Column order — typically the page's `freshChainIds`. */
  chainIds: number[];
  /** When set, that chain's column is highlighted — used on a single-chain
   *  drill-in so the matrix stays fleet-wide while marking "the chain you're
   *  on". Omitted in the fleet ('all') view. */
  highlightChainId?: number | null;
}

function Cell({ cell }: { cell: ClientChainMatrixCell }) {
  if (cell.presence.measured) {
    if (cell.presence.value.count === 0) {
      // Observed-but-not-expected row with nothing on this chain: a measured
      // zero, not a coverage judgement — a plain dot, no disclosure (there
      // is nothing more to say than "we counted, there were none").
      return (
        <span className="text-[var(--text-tertiary)]" aria-label="0 nodes on this chain">
          ·
        </span>
      );
    }
    return (
      <span className="font-mono-nums text-[var(--text-primary)]">
        {cell.presence.value.count}
      </span>
    );
  }

  // Expected client, absent here — computeClientCoverage's own two-state
  // reason, readable without a mouse (<details>, not title=; fixes H3).
  const isElsewhere = cell.coverageState === 'absent-elsewhere';
  return (
    <details className="inline-block">
      <summary
        className={`cursor-pointer list-none underline decoration-dotted ${
          isElsewhere ? 'text-[var(--warning)]' : 'text-[var(--text-tertiary)]'
        }`}
      >
        <span aria-hidden="true" className="inline-flex items-center">
          {isElsewhere ? <Clock className="w-3 h-3" /> : <CircleOff className="w-3 h-3" />}
        </span>
        <span className="sr-only">{isElsewhere ? 'not yet syncing here' : 'not deployed'}</span>
      </summary>
      <p className="mt-1 text-xs text-[var(--text-secondary)] max-w-[16rem] whitespace-normal">
        {cell.presence.reason}
      </p>
    </details>
  );
}

/**
 * The client x chain matrix (#925 step 5) — the parity engineer's artifact.
 * Replaces the repeated per-chain `ClientDiversity` panel: one structure,
 * zero repetition. Clients are rows, chains are columns, node counts are
 * cells. Cell semantics are `computeClientCoverage`'s three states, reused
 * verbatim by `buildClientChainMatrix` (lib/client-chain-matrix.ts) — see
 * that module's doc comment for the expected-vs-observed-only row split.
 *
 * Fleet-wide by construction: unlike the old panel, this does not take a
 * `context`/`selected` prop — it always describes every fresh chain, since
 * the whole point is comparing clients ACROSS chains at once.
 */
export default function ClientChainMatrix({ entries, chainIds, highlightChainId }: ClientChainMatrixProps) {
  const matrix = useMemo(() => buildClientChainMatrix(entries, chainIds), [entries, chainIds]);

  if (matrix.rows.length === 0 || chainIds.length === 0) return null;

  return (
    <section aria-label="Client chain matrix" className="card-xdc">
      <div className="flex items-center gap-2 mb-3">
        <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
        <h2 className="text-base font-medium text-[var(--text-primary)]">Client × Chain</h2>
      </div>

      <div className="overflow-x-auto">
        <table className="text-sm tracking-[-0.15px] border-collapse">
          <caption className="sr-only">
            Node count per client implementation per chain. Rows sorted expected clients first (by fleet count),
            then clients observed but not part of the fleet&apos;s expected set. Columns are chains, sorted by
            chain id.
          </caption>
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th scope="col" className="px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap">
                Client
              </th>
              {chainIds.map((chainId) => (
                <th
                  key={chainId}
                  scope="col"
                  aria-current={chainId === highlightChainId ? 'true' : undefined}
                  className={`px-3 py-2 text-right text-xs font-medium whitespace-nowrap ${
                    chainId === highlightChainId
                      ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {chainLabel(chainId)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {matrix.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className="px-3 py-1.5 text-left font-normal whitespace-nowrap align-top">
                  <span className="inline-flex items-center gap-2">
                    <ClientLogo clientKey={row.key} name={row.name} />
                    <span className="text-[var(--text-primary)]">{row.name}</span>
                    {row.expected ? (
                      <span
                        className="inline-flex items-center gap-0.5 text-[var(--success)]"
                        title="Supported — part of the fleet's expected client set"
                      >
                        <Check className="w-3 h-3" aria-hidden="true" />
                        <span className="sr-only">supported client</span>
                      </span>
                    ) : (
                      <span
                        className="inline-flex items-center gap-0.5 text-[var(--warning)]"
                        title="Unexpected — observed, but not one of the fleet's expected clients"
                      >
                        <TriangleAlert className="w-3 h-3" aria-hidden="true" />
                        <span className="sr-only">unexpected client</span>
                      </span>
                    )}
                  </span>
                  {row.syncTypes.length > 0 && (
                    <span className="block pl-7 font-mono text-xs text-[var(--text-tertiary)]">
                      {row.syncTypes.join(', ')}
                    </span>
                  )}
                </th>
                {row.cells.map((cell) => (
                  <td
                    key={cell.chainId}
                    className={`px-3 py-1.5 text-right whitespace-nowrap align-top ${
                      cell.chainId === highlightChainId ? 'bg-[var(--bg-hover)]' : ''
                    }`}
                  >
                    <Cell cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

    </section>
  );
}
