'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useTheme } from 'next-themes';
import * as echarts from 'echarts';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

export interface StatsNodeMapProps {
  nodes: StatsNode[];
}

type NodeStatus = 'active' | 'syncing' | 'offline';

const STATUS_ORDER: readonly NodeStatus[] = ['active', 'syncing', 'offline'];

/** Escape a value before interpolating it into an echarts HTML tooltip. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusOf(node: StatsNode): NodeStatus {
  if (!node.active) return 'offline';
  if (node.syncing) return 'syncing';
  return 'active';
}

/** Resolve a theme CSS var to a concrete color (echarts canvas can't parse var()). */
function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function statusColors(): Record<NodeStatus, string> {
  return {
    active: cssVar('--success', '#10B981'),
    syncing: cssVar('--warning', '#F59E0B'),
    offline: cssVar('--critical', '#EF4444'),
  };
}

/** One scatter series per status so points are colored (and named) by status. */
function buildSeries(geoNodes: StatsNode[], colors: Record<NodeStatus, string>) {
  return STATUS_ORDER.map(status => ({
    name: status.charAt(0).toUpperCase() + status.slice(1),
    type: 'scatter' as const,
    coordinateSystem: 'geo' as const,
    data: geoNodes
      .filter(n => statusOf(n) === status)
      .map(n => ({
        name: n.name,
        value: [n.lng as number, n.lat as number],
        node: n,
      })),
    symbolSize: 9,
    itemStyle: {
      color: colors[status],
      shadowBlur: 6,
      shadowColor: 'rgba(0, 0, 0, 0.4)',
    },
    emphasis: { scale: 1.6 },
  }));
}

/**
 * World map of stats nodes for /stats (issue #479, T11).
 * One point per node with known geo (null lat/lng omitted), colored by
 * status — active / syncing / offline. No arcs or connection lines.
 * The chart is initialized once per theme; node updates are pushed via
 * setOption so live refreshes don't reset the user's pan/zoom.
 */
export default function StatsNodeMap({ nodes }: StatsNodeMapProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);
  const { resolvedTheme } = useTheme();

  const geoNodes = useMemo(() => nodes.filter(n => n.lat != null && n.lng != null), [nodes]);
  const counts = geoNodes.reduce<Record<NodeStatus, number>>(
    (acc, n) => {
      acc[statusOf(n)] += 1;
      return acc;
    },
    { active: 0, syncing: 0, offline: 0 }
  );

  // Latest points in a ref so the async init can apply them once the map is ready.
  const geoNodesRef = useRef(geoNodes);
  geoNodesRef.current = geoNodes;

  // Init the chart once per theme (echarts canvas can't follow CSS var flips).
  // Skip until resolvedTheme is known — next-themes reports undefined during
  // hydration, and initializing then would double-init (and double-fetch
  // /world.json) once the real theme resolves.
  useEffect(() => {
    if (!chartRef.current || resolvedTheme == null) return;

    let cancelled = false;
    let handleResize: (() => void) | null = null;
    const colors = statusColors();

    const initChart = async () => {
      try {
        const response = await fetch('/world.json');
        if (!response.ok) throw new Error(`Failed to load world.json: ${response.status}`);
        const worldJson = await response.json();
        if (cancelled || !chartRef.current) return;

        echarts.registerMap('world', worldJson);
        const chart = echarts.init(chartRef.current, resolvedTheme === 'dark' ? 'dark' : undefined, {
          renderer: 'canvas',
        });
        chartInstanceRef.current = chart;

        chart.setOption({
          backgroundColor: 'transparent',
          // #525: echarts' built-in accessibility description + decal patterns
          // so the canvas is not a black box to screen readers.
          aria: {
            enabled: true,
            decal: { show: true },
            description: 'World map of XDC node locations. The data table below the map lists the same nodes.',
          },
          tooltip: {
            trigger: 'item',
            backgroundColor: cssVar('--bg-card', '#111827'),
            borderColor: cssVar('--border-card', 'rgba(30, 58, 95, 0.5)'),
            textStyle: { color: cssVar('--text-primary', '#F1F5F9'), fontSize: 12 },
            formatter: (params: any) => {
              if (params.seriesType !== 'scatter' || !params.data?.node) {
                return params.name != null ? escapeHtml(String(params.name)) : '';
              }
              const node = params.data.node as StatsNode;
              const status = statusOf(node);
              return [
                `<div style="font-weight:600;margin-bottom:4px;">${escapeHtml(node.name)}</div>`,
                `<div>Status: <b style="color:${colors[status]}">${status}</b></div>`,
                node.blockNumber != null ? `<div>Block: ${node.blockNumber.toLocaleString()}</div>` : '',
                node.network ? `<div>Network: ${escapeHtml(node.network)}</div>` : '',
                node.country ? `<div>Location: ${escapeHtml(node.country)}</div>` : '',
              ].join('');
            },
          },
          geo: {
            map: 'world',
            roam: true,
            zoom: 1.2,
            center: [10, 30] as [number, number],
            itemStyle: {
              areaColor: cssVar('--bg-card-hover', '#1a2332'),
              borderColor: cssVar('--border-card', 'rgba(30, 58, 95, 0.5)'),
              borderWidth: 0.5,
            },
            emphasis: {
              itemStyle: { areaColor: cssVar('--bg-card-hover', '#1a2332') },
              label: { show: false },
            },
          },
          series: buildSeries(geoNodesRef.current, colors),
        });

        handleResize = () => chart.resize();
        window.addEventListener('resize', handleResize);
      } catch (error) {
        console.error('Error initializing stats node map:', error);
      }
    };

    initChart();

    return () => {
      cancelled = true;
      if (handleResize) window.removeEventListener('resize', handleResize);
      chartInstanceRef.current?.dispose();
      chartInstanceRef.current = null;
    };
  }, [resolvedTheme]);

  // Push new node positions without re-initializing, preserving pan/zoom.
  useEffect(() => {
    const chart = chartInstanceRef.current;
    if (!chart) return;
    chart.setOption({ series: buildSeries(geoNodes, statusColors()) });
  }, [geoNodes]);

  return (
    <div>
      <div
        ref={chartRef}
        className="w-full h-[300px] sm:h-[350px] lg:h-[450px]"
        role="img"
        aria-label={`Node world map: ${counts.active} active, ${counts.syncing} syncing, ${counts.offline} offline nodes`}
      />
      {/* Legend — status conveyed by text + color (a11y) */}
      <div className="flex flex-wrap items-center gap-4 mt-2 text-[12px] text-[var(--text-secondary)]">
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="w-2 h-2 rounded-full bg-[var(--success)]" />
          Active ({counts.active})
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="w-2 h-2 rounded-full bg-[var(--warning)]" />
          Syncing ({counts.syncing})
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="w-2 h-2 rounded-full bg-[var(--critical)]" />
          Offline ({counts.offline})
        </span>
        {geoNodes.length < nodes.length && (
          <span className="text-[var(--text-secondary)]">
            {nodes.length - geoNodes.length} node(s) without geo data hidden
          </span>
        )}
      </div>
    </div>
  );
}
