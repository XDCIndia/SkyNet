'use client';

/**
 * SyncTimeline — Issue #10
 * History chart of block height over time (sparkline/area chart).
 * Uses MetricHistory data from the node detail page.
 */

import { useMemo } from 'react';
import { TrendingUp, Clock } from 'lucide-react';
import type { MetricHistory } from './types';
import { ICON_CARD } from '@/lib/design-tokens';

interface SyncTimelineProps {
  metrics: MetricHistory[];
  networkHeight?: number;
}

function formatBlockNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toString();
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function SyncTimeline({ metrics, networkHeight }: SyncTimelineProps) {
  const data = useMemo(() => {
    if (!metrics.length) return [];
    // Sort ascending by timestamp
    return [...metrics]
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
      .filter(m => m.block_height > 0);
  }, [metrics]);

  if (!data.length) {
    return (
      <div className="card-xdc">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
            <TrendingUp className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          </div>
          <div>
            <h2 className="text-base font-medium flex items-center gap-2">Sync Timeline <span className="ml-2 px-2 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></h2>
            <p className="text-xs text-[var(--text-muted)]">Block height over time</p>
          </div>
        </div>
        <div className="h-32 flex items-center justify-center text-[var(--text-muted)] text-sm">
          No historical data yet — collecting...
        </div>
      </div>
    );
  }

  const heights = data.map(d => d.block_height);
  const minH = Math.min(...heights);
  const maxH = Math.max(...heights);
  const range = maxH - minH || 1;

  // Compute SVG polyline points
  const WIDTH = 600;
  const HEIGHT = 120;
  const PADDING = { top: 10, bottom: 20, left: 0, right: 0 };
  const innerW = WIDTH - PADDING.left - PADDING.right;
  const innerH = HEIGHT - PADDING.top - PADDING.bottom;

  const points = data.map((d, i) => {
    const x = PADDING.left + (i / Math.max(data.length - 1, 1)) * innerW;
    const y = PADDING.top + innerH - ((d.block_height - minH) / range) * innerH;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  // Area fill path
  const firstX = PADDING.left;
  const lastX = PADDING.left + innerW;
  const bottomY = PADDING.top + innerH;
  const areaPath = `M${firstX},${bottomY} ` + points.join(' L') + ` L${lastX},${bottomY} Z`;

  const latest = data[data.length - 1]!;
  const oldest = data[0]!;
  const blockGain = latest.block_height - oldest.block_height;
  const timeMs = new Date(latest.timestamp).getTime() - new Date(oldest.timestamp).getTime();
  const bps = timeMs > 0 ? (blockGain / (timeMs / 1000)).toFixed(2) : null;

  // Sample some labels for x-axis (every ~25% through)
  const labelIndices = [0, Math.floor(data.length * 0.33), Math.floor(data.length * 0.66), data.length - 1];

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <TrendingUp className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        </div>
        <div className="flex-1">
          <h2 className="text-base font-medium flex items-center gap-2">Sync Timeline <span className="ml-2 px-2 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></h2>
          <p className="text-xs text-[var(--text-muted)]">Block height over time — last {data.length} samples</p>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <Clock className="w-3.5 h-3.5" />
          {formatTime(latest.timestamp)}
        </div>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-3 gap-3 mb-4">
        <div className="p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-center">
          <div className="text-xs uppercase text-[var(--text-muted)] mb-1">Current Block</div>
          <div className="font-medium font-mono text-[var(--accent-blue)]">{formatBlockNum(latest.block_height)}</div>
        </div>
        <div className="p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-center">
          <div className="text-xs uppercase text-[var(--text-muted)] mb-1">Gain (window)</div>
          <div className="font-medium font-mono text-[var(--success)]">+{formatBlockNum(blockGain)}</div>
        </div>
        <div className="p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-center">
          <div className="text-xs uppercase text-[var(--text-muted)] mb-1">Avg Speed</div>
          <div className="font-medium font-mono text-[var(--warning)]">{bps ? `${bps} b/s` : '—'}</div>
        </div>
      </div>

      {/* SVG Chart */}
      <div className="w-full overflow-hidden rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)] p-3">
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="w-full"
          style={{ height: HEIGHT }}
          preserveAspectRatio="none"
        >
          <defs>
            <linearGradient id="syncgrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-blue)" stopOpacity="0.3" />
              <stop offset="100%" stopColor="var(--accent-blue)" stopOpacity="0" />
            </linearGradient>
          </defs>

          {/* Network height reference line */}
          {networkHeight != null && networkHeight > maxH && (
            <line
              x1={PADDING.left}
              y1={PADDING.top}
              x2={PADDING.left + innerW}
              y2={PADDING.top}
              stroke="var(--critical)"
              strokeWidth="1"
              strokeDasharray="4,4"
              opacity="0.5"
            />
          )}

          {/* Area fill */}
          <path d={areaPath} fill="url(#syncgrad)" />

          {/* Line */}
          <polyline
            points={points.join(' ')}
            fill="none"
            stroke="var(--accent-blue)"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {/* Dots at ends */}
          {[data[0]!, data[data.length - 1]!].map((d, i) => {
            const idx = i === 0 ? 0 : data.length - 1;
            const x = PADDING.left + (idx / Math.max(data.length - 1, 1)) * innerW;
            const y = PADDING.top + innerH - ((d.block_height - minH) / range) * innerH;
            return (
              <circle key={i} cx={x} cy={y} r="4" fill="var(--accent-blue)" />
            );
          })}
        </svg>

        {/* X-axis labels */}
        <div className="flex justify-between text-xs text-[var(--text-secondary)] mt-1 px-1">
          {labelIndices.filter((idx, i, arr) => arr.indexOf(idx) === i).map(idx => (
            <span key={idx}>{formatTime(data[idx]?.timestamp ?? '')}</span>
          ))}
        </div>
      </div>

      {/* Y-axis range */}
      <div className="flex justify-between text-xs text-[var(--text-secondary)] mt-1 px-1">
        <span>Min: {formatBlockNum(minH)}</span>
        {networkHeight != null && (
          <span className="text-[var(--critical)]">Network: {formatBlockNum(networkHeight)}</span>
        )}
        <span>Max: {formatBlockNum(maxH)}</span>
      </div>
    </div>
  );
}
