'use client';

import { useEffect, useRef, useState } from 'react';
import LineChart from '@/components/charts/LineChart';
import type { StatsChartSeries, StatsPropagationBucket } from '@/lib/hooks/useWebSocket';

export interface StatsChartsProps {
  series: StatsChartSeries | null;
  histogram: StatsPropagationBucket[];
  /** Label of the chain the series belongs to (null when no chain is available). */
  chainLabel: string | null;
  /** #523: true when the chain has produced no guarded fresh block in 1h —
   *  empty states say so instead of a misleading "No data yet". */
  stale?: boolean;
}

/** Measure the card width so the fixed-width SVG LineChart stays responsive. */
function useContainerWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(Math.floor(w));
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/** Drop null samples, keeping block-number labels aligned with values. */
function cleanSeries(
  values: Array<number | string | null> | undefined,
  labels: Array<number> | undefined
): { data: number[]; labels: string[] } {
  const data: number[] = [];
  const outLabels: string[] = [];
  (values ?? []).forEach((v, i) => {
    if (v == null) return;
    const n = Number(v);
    if (!Number.isFinite(n)) return;
    data.push(n);
    outLabels.push(labels?.[i] != null ? `#${labels[i]}` : '');
  });
  return { data, labels: outLabels };
}

/** The ws-server sends bucketMs 10000 as the overflow sentinel meaning "2500+ ms". */
const OVERFLOW_BUCKET_MS = 10000;

// Explicit label per bucket edge so e.g. the <2500ms bucket renders '2.5s',
// not the misleading '3s' that Math.round-style formatting produced.
const BUCKET_LABELS: Record<number, string> = {
  100: '100ms',
  250: '250ms',
  500: '500ms',
  1000: '1s',
  2500: '2.5s',
  [OVERFLOW_BUCKET_MS]: '≥2.5s',
};

function bucketLabel(bucketMs: number): string {
  if (bucketMs >= OVERFLOW_BUCKET_MS) return '≥2.5s';
  return BUCKET_LABELS[bucketMs] ?? `${bucketMs}ms`;
}

function bucketDescription(bucketMs: number, count: number): string {
  // The histogram counts nodes per bucket (node-reported propagation), not blocks.
  return bucketMs >= OVERFLOW_BUCKET_MS
    ? `${count} nodes over 2500ms`
    : `${count} nodes under ${bucketMs}ms`;
}

function ChartCard({
  title,
  values,
  labels,
  color,
  unit,
  emptyText = 'No data yet',
}: {
  title: string;
  values: Array<number | string | null> | undefined;
  labels: Array<number> | undefined;
  color: string;
  unit?: string;
  emptyText?: string;
}) {
  const { ref, width } = useContainerWidth();
  const { data, labels: xLabels } = cleanSeries(values, labels);

  return (
    <div className="card-xdc">
      <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">{title}</h3>
      <div ref={ref} className="w-full overflow-hidden">
        {width > 0 && data.length >= 2 ? (
          <LineChart
            data={data}
            labels={xLabels}
            width={width}
            height={150}
            color={color}
            unit={unit}
            showArea
            ariaLabel={`${title}, last ${data.length} blocks: min ${Math.min(...data)}${unit ?? ''}, max ${Math.max(...data)}${unit ?? ''}, latest ${data[data.length - 1]}${unit ?? ''}`}
          />
        ) : (
          <div className="h-[150px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
            {emptyText}
          </div>
        )}
      </div>
    </div>
  );
}

// #768: bound the rendered chart window to the most recent N blocks so the
// page never chokes on an unbounded historical series from the WS feed.
const CHART_WINDOW_SIZE = 40;

export function sliceWindow<T>(values: Array<T | null> | undefined, labels: Array<number> | undefined) {
  if (!values || values.length === 0) return { values: [] as Array<T | null>, labels: [] as number[] };
  const start = Math.max(0, values.length - CHART_WINDOW_SIZE);
  return {
    values: values.slice(start),
    labels: labels?.slice(start) ?? [],
  };
}

/**
 * Charts row for /stats (issue #479, T11).
 * Live 40-block series (block time, difficulty, tx count, gas used) in a
 * 2×2 grid that stacks under lg, plus the block propagation histogram and a
 * top-miners ranked list. All colors come from theme CSS vars so dark/light
 * mode invert automatically.
 */
export default function StatsCharts({ series, histogram, chainLabel, stale }: StatsChartsProps) {
  // #925 step 6: a chain-wide absence collapses to ONE line, not several.
  // `stale` (#523) is a fact about the whole scope (this chain has produced
  // no guarded-fresh block in the last hour) — before this, every one of
  // Block Time / Transactions / Gas Used / Propagation independently
  // rendered the identical empty-state sentence, measured at 732px on
  // ?net=747 for one repeated fact. Demoted to a single short card; the
  // individual charts below are never reached in this case.
  if (stale) {
    return (
      <section aria-label="Block charts" className="card-xdc">
        <h2 className="text-base font-medium text-[var(--text-primary)] mb-1.5">
          Block Charts{chainLabel ? ` — ${chainLabel}` : ''}
        </h2>
        <p className="text-sm text-[var(--text-secondary)]">
          No fresh blocks reported on {chainLabel ?? 'this network'} in the last hour — chain data may be stale.
        </p>
        <p className="mt-1 text-xs text-[var(--text-tertiary)]">
          Block time, transactions, gas used and propagation all derive from the same fresh-block feed, so none of
          the four has anything different to show right now.
        </p>
      </section>
    );
  }

  const emptyText = 'No data yet';

  // #768: keep only the latest window so charts don't render all history.
  const blockTimeWindow = sliceWindow(series?.blockTime, series?.labels);
  const txCountWindow = sliceWindow(series?.txCount, series?.labels);
  const gasUsedWindow = sliceWindow(series?.gasUsed, series?.labels);

  const buckets = [...histogram].sort((a, b) => a.bucketMs - b.bucketMs);
  const maxBucketCount = Math.max(1, ...buckets.map(b => b.count));
  // #955 R7: total samples across every bucket — the histogram's own "n",
  // stated so a reader can judge how much this distribution is worth
  // trusting (a bar chart built from 1 sample looks identical to one built
  // from 1,000 without this).
  const totalSamples = buckets.reduce((sum, b) => sum + b.count, 0);

  return (
    <section aria-label="Block charts" className="space-y-4">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium text-[var(--text-secondary)]">
          Block Charts{chainLabel ? ` — ${chainLabel}` : ''}
        </h2>
      </div>

      {/* #955 R7: Difficulty and Top Miners are dropped from this grid.
          Difficulty is a flat line at 1 on XDPoS chains (not proof-of-work —
          verified over 2h: exactly 1 distinct value on 7 of 8 producing
          chains) and Top Miners is uniform by construction on a round-robin
          validator set (#947) — neither chart can carry information here. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <ChartCard
          title="Block Time"
          values={blockTimeWindow.values.map(v => (v == null ? null : Number(v) / 1000))}
          labels={blockTimeWindow.labels}
          color="var(--accent-blue)"
          unit="s"
          emptyText={emptyText}
        />
        <ChartCard
          title="Transactions per Block"
          values={txCountWindow.values}
          labels={txCountWindow.labels}
          color="var(--success)"
          emptyText={emptyText}
        />
        <ChartCard
          title="Gas Used"
          values={gasUsedWindow.values}
          labels={gasUsedWindow.labels}
          color="var(--purple)"
          emptyText={emptyText}
        />

        {/* #955 R7: renamed from "Block Propagation" — the standalone
            components/stats/BlockPropagationPanel.tsx panel is titled
            "Block propagation" and the two, sharing a label with different
            numbers from different windows, were indistinguishable in
            conversation and in an accessibility tree. This chart is a
            node-reported-propagation histogram over the current block
            window; the panel's own numbers (seal→import latency, fleet
            spread) come from skynet.block_propagation instead. */}
        <div className="card-xdc">
          <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">Propagation Latency Histogram</h3>
          {buckets.length === 0 ? (
            <div className="h-[150px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
              {emptyText}
            </div>
          ) : (
            <>
              <div
                role="img"
                aria-label={`Propagation latency histogram, n=${totalSamples}: ${buckets
                  .map(b => bucketDescription(b.bucketMs, b.count))
                  .join(', ')}`}
                className="h-[150px] flex gap-1"
              >
                {buckets.map(b => (
                  <div key={b.bucketMs} className="flex-1 flex flex-col items-center gap-1 min-w-0">
                    <span className="text-xs tabular-nums text-[var(--text-secondary)]">
                      {b.count}
                    </span>
                    {/* Fixed-height track: percentage bar heights need a definite
                        parent height or they resolve to 0 in Firefox/Safari. */}
                    <div className="w-full h-[100px] flex flex-col justify-end">
                      <div
                        title={bucketDescription(b.bucketMs, b.count)}
                        className="w-full rounded-t bg-[var(--accent-blue)]"
                        style={{ height: `${Math.max(2, (b.count / maxBucketCount) * 100)}%` }}
                      />
                    </div>
                    <span className="text-xs tabular-nums text-[var(--text-secondary)] whitespace-nowrap">
                      {bucketLabel(b.bucketMs)}
                    </span>
                  </div>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-[var(--text-tertiary)]">n = {totalSamples.toLocaleString()} node reports</p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
