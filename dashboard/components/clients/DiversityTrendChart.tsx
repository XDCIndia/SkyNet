'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useTheme } from 'next-themes';
import * as echarts from 'echarts';
import type { DiversityTrendSeries } from '@/lib/client-diversity-history';
import { SUPERMINORITY_THRESHOLD_PCT } from '@/lib/clients';

export interface DiversityTrendChartProps {
  series: DiversityTrendSeries[];
  height?: number;
}

/** Escape a value before interpolating it into an echarts HTML tooltip. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Resolve a theme CSS var to a concrete color (echarts canvas can't parse var()). */
function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

/**
 * Stable per-client colors — same mapping as the ClientDiversity share bar so
 * a client keeps its color across panels, resolved to concrete values for the
 * canvas. Unknown clients rotate through the fallbacks by rank.
 */
const KEY_COLOR_VARS: Record<string, [string, string]> = {
  xdc: ['--accent-blue', '#3B82F6'],
  geth: ['--purple', '#8B5CF6'],
  besu: ['--warning', '#F59E0B'],
  erigon: ['--orange', '#F97316'],
  reth: ['--success', '#10B981'],
  nethermind: ['--pink', '#EC4899'],
  xone: ['--cyan', '#06B6D4'],
  'xone-rs': ['--lime', '#84CC16'],
  'xone-ts': ['--indigo', '#6366F1'],
  'xone-c': ['--teal', '#14B8A6'],
  'xone-py': ['--yellow', '#EAB308'],
};
const FALLBACK_COLOR_VARS: Array<[string, string]> = [
  ['--critical', '#EF4444'],
  ['--accent-blue-light', '#60A5FA'],
];

function seriesColor(key: string, rank: number): string {
  const known = KEY_COLOR_VARS[key];
  if (known) return cssVar(known[0], known[1]);
  const fallback = FALLBACK_COLOR_VARS[rank % FALLBACK_COLOR_VARS.length];
  return fallback ? cssVar(fallback[0], fallback[1]) : cssVar('--critical', '#EF4444');
}

/** Union of all point dates, ascending — the shared x-axis. */
function collectDates(series: DiversityTrendSeries[]): string[] {
  const dates = new Set<string>();
  for (const s of series) for (const p of s.points) dates.add(p.date);
  return Array.from(dates).sort();
}

function buildOption(series: DiversityTrendSeries[]) {
  const dates = collectDates(series);
  const textColor = cssVar('--text-secondary', '#94A3B8');
  const lineColor = cssVar('--border-card', 'rgba(148, 163, 184, 0.2)');

  return {
    backgroundColor: 'transparent',
    aria: {
      enabled: true,
      description:
        'Stacked area chart of daily client share of the XDC node fleet, in percent.',
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: cssVar('--bg-card', '#111827'),
      borderColor: cssVar('--border-card', 'rgba(30, 58, 95, 0.5)'),
      textStyle: { color: cssVar('--text-primary', '#F1F5F9'), fontSize: 12 },
      formatter: (params: any) => {
        const items = Array.isArray(params) ? params : [params];
        const lines = items
          .filter((p: any) => p.value != null && Number(p.value) > 0)
          .map(
            (p: any) =>
              `<div>${p.marker} ${escapeHtml(String(p.seriesName))}: <b>${Number(p.value).toFixed(1)}%</b></div>`
          );
        return [
          `<div style="font-weight:600;margin-bottom:4px;">${escapeHtml(String(items[0]?.axisValue ?? ''))}</div>`,
          ...lines,
        ].join('');
      },
    },
    legend: {
      bottom: 0,
      textStyle: { color: textColor, fontSize: 12 },
      icon: 'roundRect',
      itemWidth: 12,
      itemHeight: 8,
    },
    grid: { top: 30, right: 16, bottom: 44, left: 44 },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: dates,
      axisLabel: { color: textColor, fontSize: 11 },
      axisLine: { lineStyle: { color: lineColor } },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      axisLabel: { color: textColor, fontSize: 11, formatter: '{value}%' },
      splitLine: { lineStyle: { color: lineColor } },
    },
    series: series.map((s, rank) => {
      const byDate = new Map(s.points.map(p => [p.date, p.pct]));
      return {
        name: s.name,
        type: 'line' as const,
        stack: 'share',
        areaStyle: { opacity: 0.35 },
        lineStyle: { width: 1.5 },
        symbol: 'none',
        color: seriesColor(s.key, rank),
        // 0-fill: a client absent from a day's snapshots contributed no share
        // that day (stacked-to-100% semantics).
        data: dates.map(d => byDate.get(d) ?? 0),
        // >66% reference line on the first series: the superminority
        // threshold (issue #476).
        markLine:
          rank === 0
            ? {
                silent: true,
                symbol: 'none',
                lineStyle: { color: cssVar('--warning', '#F59E0B'), type: 'dashed', width: 1 },
                label: {
                  color: cssVar('--warning', '#F59E0B'),
                  fontSize: 10,
                  formatter: `superminority >${SUPERMINORITY_THRESHOLD_PCT}%`,
                },
                data: [{ yAxis: SUPERMINORITY_THRESHOLD_PCT }],
              }
            : undefined,
      };
    }),
  };
}

/**
 * Daily client-diversity trend for /clients/diversity (issue #476): a
 * stacked-to-100% area chart of per-client share from the daily snapshots,
 * with a markLine at the >66% superminority threshold. Initialized once per
 * theme; new snapshots are pushed via setOption.
 */
export default function DiversityTrendChart({ series, height = 320 }: DiversityTrendChartProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);
  const { resolvedTheme } = useTheme();

  const dates = useMemo(() => collectDates(series), [series]);

  // Init once per theme (echarts canvas can't follow CSS var flips). Skip
  // until resolvedTheme is known — next-themes reports undefined during
  // hydration, and initializing then would double-init.
  useEffect(() => {
    if (!chartRef.current || resolvedTheme == null) return;

    const chart = echarts.init(chartRef.current, resolvedTheme === 'dark' ? 'dark' : undefined, {
      renderer: 'canvas',
    });
    chartInstanceRef.current = chart;
    chart.setOption(buildOption(series));

    const handleResize = () => chart.resize();
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      chartInstanceRef.current?.dispose();
      chartInstanceRef.current = null;
    };
  }, [resolvedTheme]);

  // Push new snapshots without re-initializing.
  useEffect(() => {
    const chart = chartInstanceRef.current;
    if (!chart || dates.length === 0) return;
    chart.setOption(buildOption(series));
  }, [series, dates.length]);

  // The chart container stays mounted even with no data — unmounting it on
  // the first (empty) render would leave the init effect with a null ref and
  // no dep change to retrigger it once snapshots arrive.
  return (
    <div className="relative" style={{ height }}>
      <div
        ref={chartRef}
        className="w-full h-full"
        role="img"
        aria-label={
          dates.length > 0
            ? `Client diversity trend over ${dates.length} days: ${series.map(s => s.name).join(', ')}`
            : 'Client diversity trend — no snapshot history yet'
        }
      />
      {dates.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-[var(--text-tertiary)] text-center px-4">
          No snapshot history yet — the trend fills in as daily snapshots accrue.
        </div>
      )}
    </div>
  );
}
