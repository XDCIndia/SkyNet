'use client';

import { useMemo } from 'react';
import { Boxes, Clock, CircleOff } from 'lucide-react';
import {
  buildClientChainMatrix,
  findSingleInstanceEverywhere,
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
export default function ClientChainMatrix({ entries, chainIds }: ClientChainMatrixProps) {
  const matrix = useMemo(() => buildClientChainMatrix(entries, chainIds), [entries, chainIds]);
  const singleInstance = useMemo(() => findSingleInstanceEverywhere(matrix), [matrix]);

  if (matrix.rows.length === 0 || chainIds.length === 0) return null;

  const hasObservedOnlyRow = matrix.rows.some((r) => !r.expected);

  return (
    <section aria-label="Client chain matrix" className="card-xdc">
      <div className="flex items-center gap-2 mb-3">
        <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
        <h2 className="text-base font-medium text-[var(--text-primary)]">Client × Chain</h2>
        <span className="text-xs text-[var(--text-secondary)]">
          {matrix.rows.length} client key{matrix.rows.length === 1 ? '' : 's'} across {chainIds.length} chain
          {chainIds.length === 1 ? '' : 's'}
        </span>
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
                  className="px-3 py-2 text-right text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap"
                >
                  {chainLabel(chainId)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {matrix.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className="px-3 py-1.5 text-left font-normal whitespace-nowrap">
                  <span className="inline-flex items-center gap-2">
                    <ClientLogo clientKey={row.key} name={row.name} />
                    <span className="text-[var(--text-primary)]">{row.name}</span>
                    {!row.expected && (
                      <span className="text-[var(--text-tertiary)]" aria-label="observed, not part of the fleet's expected-client set">
                        *
                      </span>
                    )}
                  </span>
                </th>
                {row.cells.map((cell) => (
                  <td key={cell.chainId} className="px-3 py-1.5 text-right whitespace-nowrap">
                    <Cell cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-3 pt-3 border-t border-[var(--border-card)] space-y-1.5 text-xs text-[var(--text-tertiary)]">
        {hasObservedOnlyRow && (
          <p>
            * observed on the fleet but not one of the clients this fleet is designed to run everywhere (e.g.
            classic xdc, migrating off mainnet/Apothem — #935) — a zero for these is a measured count, never a
            &quot;not yet deployed&quot; judgement.
          </p>
        )}
        {singleInstance.length > 0 ? (
          <p>
            <span className="font-medium text-[var(--text-secondary)]">Superminority risk:</span>{' '}
            {singleInstance.map((r) => r.name).join(', ')} run{singleInstance.length === 1 ? 's' : ''} as the only
            node of its kind on every chain {singleInstance.length === 1 ? 'it' : 'they'} appear
            {singleInstance.length === 1 ? 's' : ''} on — no in-chain redundancy for{' '}
            {singleInstance.length === 1 ? 'that client' : 'these clients'}.
          </p>
        ) : (
          <p>No client is single-instance on every chain it appears on, in this measurement.</p>
        )}
      </div>
    </section>
  );
}
