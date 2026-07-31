'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import * as echarts from 'echarts';
import { MapPin, Maximize2, Minimize2 } from 'lucide-react';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import { computeLocationSpread, shouldCollapseMap, type LocationSpread } from '@/lib/stats-map';

export interface StatsNodeMapProps {
  nodes: StatsNode[];
  /**
   * Chain-filter identity (e.g. StatsPageContent's `selected`) — resets a
   * manual "show the map anyway" expansion when the viewed chain changes,
   * mirroring StatsNodeTable's listId reset (#872: a user's per-list UI
   * choice should not silently carry over once the underlying list is a
   * different chain). Optional — omitting it just means an expansion
   * persists across re-renders of the same instance.
   */
  listId?: number | 'all';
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
 * The interactive echarts world map — the expensive path (a world.json
 * fetch, an echarts canvas init) — split into its own component so it is
 * only ever mounted when the map is actually shown; StatsNodeMap's collapsed
 * branch renders CollapsedMapSummary instead and never touches this at all.
 */
function FullNodeMap({ nodes }: { nodes: StatsNode[] }) {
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
      <div className="flex flex-wrap items-center gap-4 mt-2 text-xs text-[var(--text-secondary)]">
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

/**
 * Compact stand-in for the map when there is <= 1 distinct real location to
 * plot (#913 phase 4) — the common case on private chains, where the whole
 * fleet is one operator's datacenter. A world map with a single pin (or
 * zero, when nobody on the chain reports a location) is pure vertical cost:
 * the world.json fetch and the echarts canvas init never happen at all in
 * this branch (see FullNodeMap — only mounted from the expanded branch).
 *
 * Deliberately does not merge "zero located nodes" and "one shared
 * location" into identical copy: they are different facts (no signal at
 * all, vs. a real signal that happens to be a single point) even though
 * both collapse the same way visually.
 */
function CollapsedMapSummary({
  spread,
  nodes,
  onExpand,
}: {
  spread: LocationSpread;
  nodes: StatsNode[];
  onExpand: () => void;
}) {
  const label = useMemo(() => {
    if (spread.singleLocation == null) return null;
    const match = nodes.find(
      n => n.lat === spread.singleLocation!.lat && n.lng === spread.singleLocation!.lng && n.country
    );
    return match?.country ?? null;
  }, [spread.singleLocation, nodes]);

  const summary =
    spread.distinctLocations === 0
      ? `No node on this chain reports a location${spread.totalNodes > 0 ? ` (${spread.totalNodes} node(s), 0 with coordinates)` : ''}.`
      : `All ${spread.nodesWithLocation} node(s) with a reported location are at the same point${label ? ` — ${label}` : ''}.`;

  return (
    <div className="flex flex-col items-center justify-center gap-2 h-[120px] text-center px-4">
      <MapPin className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
      <p role="status" className="text-sm text-[var(--text-secondary)]">
        {summary}
        {spread.distinctLocations > 0 && spread.nodesWithoutLocation > 0 && (
          <span className="block text-xs text-[var(--text-tertiary)] mt-0.5">
            {spread.nodesWithoutLocation} node(s) report no location.
          </span>
        )}
      </p>
      <p className="text-xs text-[var(--text-tertiary)]">
        Map auto-collapsed: a world map with one pin adds height, not information.
      </p>
      <button
        type="button"
        onClick={onExpand}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--accent-blue)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
      >
        <Maximize2 className="w-3 h-3" aria-hidden="true" />
        Show map anyway
      </button>
    </div>
  );
}

/**
 * World map of stats nodes for /stats (issue #479, T11), auto-collapsing to
 * a compact summary when the node set has <= 1 distinct real location
 * (#913 phase 4) — the common case on private chains. "Distinct location"
 * is computed from real (lat,lng) pairs only: nodes missing either
 * coordinate are never merged into one shared "unknown" bucket (see
 * lib/stats-map.ts's computeLocationSpread doc comment) — they simply don't
 * contribute to the location count either way.
 *
 * One point per geo-located node, colored by status — active / syncing /
 * offline. No arcs or connection lines. The chart is initialized once per
 * theme; node updates are pushed via setOption so live refreshes don't reset
 * the user's pan/zoom.
 */
export default function StatsNodeMap({ nodes, listId }: StatsNodeMapProps) {
  const spread = useMemo(
    () => computeLocationSpread(nodes.map(n => ({ lat: n.lat, lng: n.lng }))),
    [nodes]
  );
  const collapsedByDefault = shouldCollapseMap(spread);

  const [expanded, setExpanded] = useState(false);
  // Reset a manual "show anyway" expansion when the viewed chain changes —
  // mirrors StatsNodeTable's listId-driven pagination reset (#872): a
  // per-list UI choice must not silently leak onto an unrelated chain's map.
  const prevListIdRef = useRef(listId);
  useEffect(() => {
    if (prevListIdRef.current !== listId) {
      prevListIdRef.current = listId;
      setExpanded(false);
    }
  }, [listId]);

  if (collapsedByDefault && !expanded) {
    return <CollapsedMapSummary spread={spread} nodes={nodes} onExpand={() => setExpanded(true)} />;
  }

  return (
    <div>
      <FullNodeMap nodes={nodes} />
      {collapsedByDefault && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
        >
          <Minimize2 className="w-3 h-3" aria-hidden="true" />
          Collapse map
        </button>
      )}
    </div>
  );
}
