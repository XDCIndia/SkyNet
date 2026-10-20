'use client';

import { useMemo } from 'react';
import { Server, Blocks, Clock, Zap, CheckCircle2, Globe } from 'lucide-react';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';

export interface StatsSummaryTilesProps {
  nodes: StatsNodesPayload;
  selected: number | 'all';
  networkCount: number;
}

function average(values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v != null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0) / present.length;
}

/**
 * Summary stat tiles for /stats (issue #479, T8).
 * Nodes (active/total) · Best Block · Avg Block Time · Avg Propagation ·
 * Last Committed · Networks — derived from the live `nodes` payload and
 * scoped to the selected network ('all' aggregates across networks).
 */
export default function StatsSummaryTiles({ nodes, selected, networkCount }: StatsSummaryTilesProps) {
  const stats = useMemo(() => {
    const allNodes = nodes.nodes ?? [];
    const summaries = nodes.network ?? [];
    const scopedNodes = selected === 'all' ? allNodes : allNodes.filter(n => n.chainId === selected);
    const scopedSummaries = selected === 'all' ? summaries : summaries.filter(s => s.chainId === selected);

    // #515: count all recently-active nodes, matching v_stats_network's
    // active_count (syncing-but-live nodes are still live).
    const active = scopedNodes.filter(n => n.active).length;
    const total = scopedNodes.length;

    let bestBlock: number | null = null;
    for (const s of scopedSummaries) {
      // #537: a stale chain's bestBlock is history, not a live tip.
      if (s.blocksFresh === false) continue;
      if (s.bestBlock != null && (bestBlock == null || s.bestBlock > bestBlock)) bestBlock = s.bestBlock;
    }
    if (bestBlock == null) {
      for (const n of scopedNodes) {
        // #537: same liveness rule StatsPageContent applies for "Behind" —
        // a dead node stuck at an old height must not become the best block.
        if (n.active && n.blockNumber != null && (bestBlock == null || n.blockNumber > bestBlock)) bestBlock = n.blockNumber;
      }
    }

    const avgBlockTime = average(scopedSummaries.map(s => s.avgBlockTime));
    const avgPropagation =
      average(scopedSummaries.map(s => s.avgPropagationMs)) ??
      average(scopedNodes.map(n => n.propagationMs));

    let lastCommitted: number | null = null;
    for (const n of scopedNodes) {
      // #609: same liveness rule as Best Block (#537) — a dead node's last
      // committed height is history, not current finality.
      const num = n.active ? n.lastCommitted?.number : null;
      if (num != null && (lastCommitted == null || num > lastCommitted)) lastCommitted = num;
    }

    // #523: stale when every scoped chain reports blocksFresh === false (no
    // guarded fresh block in the last hour). Undefined (field absent on older
    // servers) is treated as fresh — don't cry stale on a mixed-version deploy.
    const scopedFresh = scopedSummaries.map(s => s.blocksFresh);
    const stale =
      scopedFresh.length > 0 && scopedFresh.every(f => f === false);

    return { active, total, bestBlock, avgBlockTime, avgPropagation, lastCommitted, stale };
  }, [nodes, selected]);

  const tiles = [
    {
      label: 'Nodes',
      value: `${stats.active}/${stats.total}`,
      icon: <Server className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Best Block',
      value: stats.bestBlock != null ? stats.bestBlock.toLocaleString() : '—',
      icon: <Blocks className="w-5 h-5" aria-hidden="true" />,
      badge: stats.stale ? 'stale' : null,
      title: stats.stale
        ? 'No fresh blocks reported in the last hour — reported heights may be stale'
        : undefined,
    },
    {
      label: 'Avg Block Time',
      value: stats.avgBlockTime != null ? `${(stats.avgBlockTime / 1000).toFixed(1)}s` : '—',
      icon: <Clock className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Avg Propagation',
      value: stats.avgPropagation != null ? `${(Math.max(0, stats.avgPropagation) / 1000).toFixed(1)}s` : '—',
      icon: <Zap className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Last Committed',
      value: stats.lastCommitted != null ? `#${stats.lastCommitted.toLocaleString()}` : '—',
      icon: <CheckCircle2 className="w-5 h-5" aria-hidden="true" />,
    },
    // #1213: a single-chain view has exactly one network — the tile carries
    // no information there, so it renders only for the fleet-wide view.
    ...(selected === 'all'
      ? [
          {
            label: 'Networks',
            value: String(networkCount),
            icon: <Globe className="w-5 h-5" aria-hidden="true" />,
          },
        ]
      : []),
  ];

  return (
    <div className={`grid grid-cols-2 sm:grid-cols-3 gap-3 ${selected === 'all' ? 'lg:grid-cols-6' : 'lg:grid-cols-5'}`}>
      {tiles.map(({ label, value, icon, badge, title }) => (
        <div
          key={label}
          title={title}
          className="card-xdc"
        >
          <div className="flex items-center gap-2 mb-2 text-[var(--text-secondary)]">
            {icon}
            <span className="text-xs">{label}</span>
            {badge && (
              <span className="ml-auto text-xs uppercase tracking-wide px-1.5 py-0.5 rounded-xl bg-[var(--warning)]/15 text-[var(--warning)]">
                {badge}
              </span>
            )}
          </div>
          <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)]">
            {value}
          </div>
        </div>
      ))}
    </div>
  );
}
