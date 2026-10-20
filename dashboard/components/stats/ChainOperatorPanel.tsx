'use client';

import { useMemo } from 'react';
import { Server } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { Measured } from '@/lib/measured-contract';
import type { ObservedProducerSet, ValidatorSetCounts } from '@/lib/xdpos-panel';
import { txpoolSummary, seatedCoverage } from '@/lib/stats-operator';
import { formatDurationHuman } from '@/lib/chain-tip-age';

const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

/**
 * #1207 — operator view of one chain: txpool summary over live nodes, and per
 * seated masternode which monitored node reports that coinbase plus when it
 * last sealed. Every cell is measured or "—"; txpools are never summed (each
 * node's pool is a view of one shared mempool).
 */
export default function ChainOperatorPanel({
  chainLabel,
  nodes,
  validatorSet,
  validatorSetReason,
  producers,
  nowMs,
}: {
  chainLabel: string;
  /** Nodes of THIS chain only. */
  nodes: StatsNode[];
  validatorSet: ValidatorSetCounts | null;
  /** Why the validator set is unmeasured (from the xdpos-panel route), when it is. */
  validatorSetReason: string | null;
  producers: Measured<ObservedProducerSet> | undefined;
  nowMs: number | null;
}) {
  const tx = useMemo(() => txpoolSummary(nodes), [nodes]);
  const producerList = producers?.measured ? producers.value.producers : null;
  const coverage = useMemo(() => seatedCoverage(validatorSet, nodes, producerList), [validatorSet, nodes, producerList]);
  const ago = (iso: string | null) => {
    const t = iso ? Date.parse(iso) : NaN;
    return nowMs != null && Number.isFinite(t) ? `${formatDurationHuman(Math.max(0, nowMs - t))} ago` : null;
  };
  const uncovered = coverage?.filter((r) => r.nodeNames.length === 0).length ?? 0;

  return (
    <section aria-label="Chain operator summary" className="card-xdc">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[var(--text-primary)]">Operator summary</h2>
        </div>
        <span className="text-xs text-[var(--text-secondary)]">{chainLabel}</span>
      </div>

      <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">Txpool (live nodes)</h3>
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-2 text-sm mb-4">
        <div>
          <dt className="text-xs text-[var(--text-tertiary)]">Pending, max</dt>
          <dd className="font-mono-nums text-[var(--text-primary)]">{tx.pendingMax?.toLocaleString() ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--text-tertiary)]">Pending, median</dt>
          <dd className="font-mono-nums text-[var(--text-primary)]">{tx.pendingMedian?.toLocaleString() ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--text-tertiary)]">Queued, max</dt>
          <dd
            className="font-mono-nums text-[var(--text-primary)]"
            title={tx.queuedReporting === 0 ? 'Unmeasured: no live node reports queued (ethstats sends pending only; agents report txpool_status)' : undefined}
          >
            {tx.queuedMax?.toLocaleString() ?? '—'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--text-tertiary)]">Reporting</dt>
          <dd className="font-mono-nums text-[var(--text-primary)]">
            {tx.pendingReporting}/{tx.nodes} pending · {tx.queuedReporting}/{tx.nodes} queued
          </dd>
        </div>
      </dl>

      <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
        Seated masternodes
        {validatorSet ? ` · epoch ${validatorSet.epoch}` : ''}
        {validatorSet && (validatorSet.standbyAddresses?.length ?? 0) > 0 ? ` · ${validatorSet.standbyAddresses!.length} standby` : ''}
      </h3>
      {coverage === null ? (
        <p className="text-sm text-[var(--text-tertiary)]">Unmeasured{validatorSetReason ? `: ${validatorSetReason}` : '.'}</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Seated masternodes, the monitored nodes reporting each coinbase, and last sealed block</caption>
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-left text-xs text-[var(--text-secondary)]">
                  <th scope="col" className="py-1.5 pr-3 font-medium">Masternode</th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">Monitored node</th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">Last sealed</th>
                  <th scope="col" className="py-1.5 font-medium">
                    Blocks
                    {producers?.measured
                      ? ` (#${producers.value.windowStartBlock.toLocaleString()}–${producers.value.windowEndBlock.toLocaleString()})`
                      : ''}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {coverage.map((r) => (
                  <tr key={r.address}>
                    <td className="py-1.5 pr-3 font-mono text-[var(--text-secondary)]" title={r.address}>
                      {short(r.address)}
                    </td>
                    <td className="py-1.5 pr-3 max-w-[260px] truncate" title={r.nodeNames.join(', ')}>
                      {r.nodeNames.length > 0 ? (
                        r.nodeNames.join(', ')
                      ) : (
                        <span className="text-[var(--warning)]" title="No live monitored node reports this coinbase">
                          None reporting
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 font-mono-nums whitespace-nowrap">
                      {r.lastBlockNumber != null ? `#${r.lastBlockNumber.toLocaleString()}` : '—'}
                      {ago(r.lastBlockTs) && <span className="block text-xs text-[var(--text-tertiary)]">{ago(r.lastBlockTs)}</span>}
                    </td>
                    <td className="py-1.5 font-mono-nums">{r.blocksInWindow?.toLocaleString() ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-[var(--text-tertiary)]">
            {uncovered > 0
              ? `${uncovered} of ${coverage.length} seated masternodes have no live monitored node reporting that coinbase. `
              : `Every seated masternode has a live monitored node. `}
            Node coinbases are each node&apos;s own report; sealing is observed from recorded blocks.
          </p>
        </>
      )}
    </section>
  );
}
