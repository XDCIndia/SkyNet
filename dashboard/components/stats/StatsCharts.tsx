'use client';

import { useEffect, useRef, useState } from 'react';
import LineChart from '@/components/charts/LineChart';
import type {
  StatsChartSeries,
  StatsPropagationBucket,
  StatsTopMiner,
} from '@/lib/hooks/useWebSocket';

export interface StatsChartsProps {
  series: StatsChartSeries | null;
  histogram: StatsPropagationBucket[];
  topMiners: StatsTopMiner[];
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

function truncateAddress(addr: string): string {
  if (addr.length <= 14) return addr;
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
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
export default function StatsCharts({ series, histogram, topMiners, chainLabel, stale }: StatsChartsProps) {
  // #925 step 6: a chain-wide absence collapses to ONE line, not six.
  // `stale` (#523) is a fact about the whole scope (this chain has produced
  // no guarded-fresh block in the last hour) — before this, every one of
  // Block Time / Difficulty / Transactions / Gas Used / Block Propagation /
  // Top Miners independently rendered the identical empty-state sentence,
  // measured at 732px on ?net=747 for one repeated fact. Demoted to a single
  // short card; the individual charts below are never reached in this case.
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
          Block time, difficulty, transactions, gas used, propagation and top miners all derive from the same
          fresh-block feed, so none of the six has anything different to show right now.
        </p>
      </section>
    );
  }

  const emptyText = 'No data yet';

  // #768: keep only the latest window so charts don't render all history.
  const blockTimeWindow = sliceWindow(series?.blockTime, series?.labels);
  const difficultyWindow = sliceWindow(series?.difficulty, series?.labels);
  const txCountWindow = sliceWindow(series?.txCount, series?.labels);
  const gasUsedWindow = sliceWindow(series?.gasUsed, series?.labels);

  const buckets = [...histogram].sort((a, b) => a.bucketMs - b.bucketMs);
  const maxBucketCount = Math.max(1, ...buckets.map(b => b.count));
  const miners = [...topMiners].sort((a, b) => b.blocks - a.blocks).slice(0, 10);
  const maxMinerBlocks = Math.max(1, ...miners.map(m => m.blocks));

  return (
    <section aria-label="Block charts" className="space-y-4">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium text-[var(--text-secondary)]">
          Block Charts{chainLabel ? ` — ${chainLabel}` : ''}
        </h2>
      </div>

      {/* 2×2 grid, stacks under lg */}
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
          title="Difficulty"
          values={difficultyWindow.values}
          labels={difficultyWindow.labels}
          color="var(--warning)"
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
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Propagation histogram */}
        <div className="card-xdc">
          <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">
            Block Propagation
          </h3>
          {buckets.length === 0 ? (
            <div className="h-[150px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
              {emptyText}
            </div>
          ) : (
            <div
              role="img"
              aria-label={`Propagation histogram: ${buckets.map(b => bucketDescription(b.bucketMs, b.count)).join(', ')}`}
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
          )}
        </div>

        {/* Top miners */}
        <div className="card-xdc">
          <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">Top Miners</h3>
          {miners.length === 0 ? (
            <div className="h-[150px] flex items-center justify-center text-center px-4 text-xs text-[var(--text-secondary)]">
              {emptyText}
            </div>
          ) : (
            <ol className="space-y-1.5">
              {miners.map((m, idx) => (
                <li key={m.miner} className="flex items-center gap-2 text-sm">
                  <span className="w-5 text-right tabular-nums text-[var(--text-tertiary)]">
                    {idx + 1}
                  </span>
                  <span
                    className="font-mono text-[var(--text-primary)] whitespace-nowrap"
                    title={m.miner}
                  >
                    {truncateAddress(m.miner)}
                  </span>
                  <span className="flex-1 h-1.5 rounded-full bg-[var(--border-subtle)] overflow-hidden">
                    <span
                      className="block h-full rounded-full bg-[var(--success)]"
                      style={{ width: `${(m.blocks / maxMinerBlocks) * 100}%` }}
                    />
                  </span>
                  <span className="tabular-nums text-[var(--text-secondary)] w-10 text-right">
                    {m.blocks}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </section>
  );
}
