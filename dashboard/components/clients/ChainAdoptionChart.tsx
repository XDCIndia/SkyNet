'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { ChainAdoption } from '@/lib/client-adoption';

interface ChainAdoptionChartProps {
  chain: ChainAdoption;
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

// Design-token colors by version recency: latest = green, stale = amber,
// anything in between rotates through the accent palette.
const MID_COLORS = ['var(--accent-blue)', 'var(--purple)', 'var(--cyan)', 'var(--pink)'];

/**
 * Per-chain version adoption chart (issue #490): one horizontal stacked bar
 * per client, stacks = versions seen on the network. Stale segments (older
 * than the staleness window behind the latest seen version) are amber.
 */
export default function ChainAdoptionChart({ chain }: ChainAdoptionChartProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!chartRef.current || chain.clients.length === 0) return;

    if (chartInstanceRef.current) {
      chartInstanceRef.current.dispose();
    }
    const chart = echarts.init(chartRef.current, 'dark', { renderer: 'canvas' });
    chartInstanceRef.current = chart;

    const clientNames = chain.clients.map(c => c.name);

    // Union of versions across the chain's clients, one series each.
    const versionSet = new Set<string>();
    for (const c of chain.clients) {
      for (const v of c.versions) versionSet.add(v.version);
    }

    const series = Array.from(versionSet).map(version => {
      let midRank = 0;
      return {
        name: version,
        type: 'bar' as const,
        stack: 'versions',
        barMaxWidth: 26,
        data: chain.clients.map(c => {
          const entry = c.versions.find(v => v.version === version);
          if (!entry) return null;
          const color = entry.stale
            ? 'var(--warning)'
            : version === c.latestVersion
              ? 'var(--success)'
              : MID_COLORS[midRank++ % MID_COLORS.length];
          return {
            value: entry.count,
            itemStyle: { color },
            // Carried through for the tooltip formatter.
            pct: entry.pct,
            stale: entry.stale,
            clientName: c.name,
          };
        }),
      };
    });

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item' as const,
        backgroundColor: 'rgba(17, 24, 39, 0.95)',
        borderColor: 'rgba(255, 255, 255, 0.06)',
        textStyle: { color: 'var(--text-primary)', fontFamily: 'var(--font-fira-sans)' },
        formatter: (params: any) => {
          const d = params?.data;
          if (!d) return '';
          return [
            `<div style="font-weight:600;margin-bottom:4px;">${escapeHtml(String(d.clientName))} · ${escapeHtml(String(params.seriesName))}</div>`,
            `<div style="font-size:12px;color:var(--text-secondary);">${d.value} node${d.value === 1 ? '' : 's'} · ${d.pct}% of client</div>`,
            d.stale
              ? `<div style="font-size:12px;color:var(--warning);">Stale — a newer version has been out for a while</div>`
              : '',
          ].join('');
        },
      },
      grid: { left: 8, right: 16, top: 8, bottom: 8, containLabel: true },
      xAxis: {
        type: 'value' as const,
        axisLabel: { color: 'var(--text-muted)', fontSize: 10 },
        splitLine: { lineStyle: { color: 'rgba(255,255,255,0.05)' } },
      },
      yAxis: {
        type: 'category' as const,
        data: clientNames,
        axisLabel: { color: 'var(--text-secondary)', fontSize: 11 },
        axisLine: { show: false },
        axisTick: { show: false },
      },
      series,
    });

    const handleResize = () => chart.resize();
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      chart.dispose();
      chartInstanceRef.current = null;
    };
  }, [chain]);

  const height = Math.max(120, chain.clients.length * 44 + 40);

  return (
    <div
      ref={chartRef}
      style={{ height }}
      role="img"
      aria-label={`Version adoption for ${chain.label}`}
    />
  );
}
