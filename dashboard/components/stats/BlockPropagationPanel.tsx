'use client';

import { useEffect, useState } from 'react';
import { Radio } from 'lucide-react';
import { DataState } from '@/components/ui/DataState';
import {
  deriveListDataState,
  unmeasuredState,
  type DataState as DataStateValue,
} from '@/lib/data-state';
import type { PropagationPanelSummary } from '@/lib/block-propagation-panel';

export interface BlockPropagationPanelProps {
  chainId: number;
  chainLabel: string;
}

interface ApiPayload {
  windowBlocks: number;
  tableReady: boolean;
  summary: PropagationPanelSummary | null;
}

/** Dashed-outline, shape+text "Unmeasured" chip — never colour alone (#913), matching XdposConsensusPanel's convention. */
function UnmeasuredChip({ reason, label = 'Unmeasured' }: { reason: string; label?: string }) {
  return (
    <span
      title={reason}
      className="inline-flex items-center gap-1 rounded-xl border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-muted)]"
    >
      {label}
    </span>
  );
}

/**
 * Block propagation panel (#913 phase 4) — surfaces skynet.block_propagation
 * (5M+ rows, live, previously read by no view on /stats) as two distinct
 * honest metrics rather than one conflated "propagation" number:
 *
 *   1. Import-latency trend (avg/median/p95 seal→import delay) — real on
 *      every chain with at least one report, even a chain with only one
 *      reporting node.
 *   2. Per-block fleet spread (how widely one block's import was observed
 *      across independently-reporting nodes) — verified against production
 *      to be structurally unmeasurable on chains 50 (mainnet) and 51
 *      (Apothem): both have exactly one node wired into the ethstats
 *      ingest path that writes this table, so no block ever has two
 *      independent observers to compare. Rendered as an explicit
 *      `Unmeasured` chip naming that cause — never a fabricated 0ms and
 *      never a single-sample "spread" — see lib/block-propagation-panel.ts.
 */
export default function BlockPropagationPanel({ chainId, chainLabel }: BlockPropagationPanelProps) {
  const [data, setData] = useState<ApiPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFetchError(null);
    fetch(`/api/v1/stats/block-propagation?chainId=${chainId}`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        if (!json.success) throw new Error(json.error || 'request failed');
        setData({
          windowBlocks: json.data.windowBlocks,
          tableReady: json.data.tableReady,
          summary: json.data.summary,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [chainId]);

  // Outer panel state: loading/error beat everything (never render "empty"
  // before the fetch resolves — the #883 `/alerts` false-all-clear class of
  // bug); a missing table is 'unmeasured' (no data SOURCE at all, not zero
  // rows); a present table with zero rows in the window is 'empty'; a real
  // summary is 'ready'. summarizePropagation() returning null is exactly
  // that "read successfully, zero rows" case, which is why it maps to
  // 'empty' via the unmeasuredReason-less deriveListDataState path.
  const dataState: DataStateValue = data && !data.tableReady
    ? unmeasuredState(
        'skynet.block_propagation has not been created on this environment yet (migration 136 not applied) — no writer exists to read from at all.'
      )
    : deriveListDataState({
        loading,
        error: fetchError,
        items: data?.summary ? [data.summary] : data ? [] : null,
      });

  const summary = data?.summary ?? null;

  return (
    <section aria-label="Block propagation" className="card-xdc">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Radio className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[var(--text-primary)]">Block propagation</h2>
        </div>
        <span className="text-xs text-[var(--text-secondary)]">{chainLabel}</span>
      </div>

      <DataState
        state={dataState}
        empty={{
          title: 'No propagation reports in range',
          description: 'skynet.block_propagation exists but has no rows for this chain in the sampled window.',
        }}
      >
        {summary && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* 1. Import-latency trend — real on every chain, even a single reporter. */}
            <div>
              <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
                Import latency (seal → import)
              </h3>
              <p className="text-sm text-[var(--text-primary)]">
                {summary.medianMs.toLocaleString()} ms median
                <span className="text-[var(--text-tertiary)]">
                  {' '}
                  · {summary.avgMs.toLocaleString()} ms avg · {summary.p95Ms.toLocaleString()} ms p95
                </span>
              </p>
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                {summary.totalReports.toLocaleString()} report(s) from {summary.reportingNodes} node(s), over{' '}
                {summary.windowBlocks.toLocaleString()} recent block(s).
              </p>
            </div>

            {/* 2. Per-block fleet spread — measured only when >= 2 independent
                observers exist for the same block; unmeasured with the real
                cause otherwise (chains 50/51: exactly 1 reporting node). */}
            <div>
              <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
                Per-block fleet spread
              </h3>
              {summary.spread.measured ? (
                <>
                  <p className="text-sm text-[var(--text-primary)]">
                    {summary.spread.value.medianBlockSpreadMs.toLocaleString()} ms median
                    <span className="text-[var(--text-tertiary)]">
                      {' '}
                      · {summary.spread.value.maxBlockSpreadMs.toLocaleString()} ms max
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                    Across {summary.spread.value.sampleBlocks.toLocaleString()} block(s) with 2+ independent
                    reports.
                  </p>
                </>
              ) : (
                <div className="mt-0.5">
                  <UnmeasuredChip reason={summary.spread.reason} />
                  <p className="mt-1 text-xs text-[var(--text-tertiary)]">{summary.spread.reason}</p>
                </div>
              )}
            </div>
          </div>
        )}
        {summary && <BucketTable chainId={chainId} />}
      </DataState>
    </section>
  );
}

interface Bucket {
  label: string;
  blocks: number;
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
}
const DIMENSIONS = [
  { id: 'size', label: 'Block size' },
  { id: 'gas', label: 'Gas used' },
  { id: 'txs', label: 'Tx count' },
] as const;

/** #1175: p50/p95 propagation per block size / gas / tx-count bucket. */
function BucketTable({ chainId }: { chainId: number }) {
  const [by, setBy] = useState<(typeof DIMENSIONS)[number]['id']>('size');
  const [buckets, setBuckets] = useState<Bucket[] | null>(null);
  const [ready, setReady] = useState(true);

  useEffect(() => {
    const ctrl = new AbortController();
    setBuckets(null);
    fetch(`/api/v1/network/propagation?chainId=${chainId}&blocks=100&by=${by}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((json) => {
        setBuckets(json?.data?.buckets ?? []);
        setReady(json?.data?.bucketsReady !== false);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setBuckets([]);
      });
    return () => ctrl.abort();
  }, [chainId, by]);

  return (
    <div className="mt-4">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-2">
        <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide">
          Propagation by bucket
        </h3>
        <div role="group" aria-label="Bucket dimension" className="flex gap-1">
          {DIMENSIONS.map((d) => (
            <button
              key={d.id}
              type="button"
              aria-pressed={by === d.id}
              onClick={() => setBy(d.id)}
              className={`rounded-xl border border-[var(--border-subtle)] px-2 py-0.5 text-xs ${
                by === d.id ? 'bg-[var(--bg-hover)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              {d.label}
            </button>
          ))}
        </div>
      </div>
      {buckets === null ? (
        <p className="text-xs text-[var(--text-tertiary)]">Loading…</p>
      ) : !ready || buckets.every((b) => b.samples === 0) ? (
        <UnmeasuredChip
          label="No data"
          reason="No blocks with a stored size/gas/tx count overlap the propagation window (size needs migration 281 and re-indexing)."
        />
      ) : (
        <table className="w-full text-sm" aria-label={`Propagation latency by ${by} bucket`}>
          <thead>
            <tr className="text-xs text-[var(--text-tertiary)] text-left">
              <th className="font-medium py-1">Bucket</th>
              <th className="font-medium py-1">p50 ms</th>
              <th className="font-medium py-1">p95 ms</th>
              <th className="font-medium py-1">Blocks</th>
            </tr>
          </thead>
          <tbody className="font-mono-nums">
            {buckets.map((b) => (
              <tr key={b.label} className="border-t border-[var(--border-subtle)]">
                <td className="py-1">{b.label}</td>
                <td>{b.p50Ms ?? '—'}</td>
                <td>{b.p95Ms ?? '—'}</td>
                <td>{b.blocks}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
