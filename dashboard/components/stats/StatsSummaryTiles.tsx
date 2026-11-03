'use client';

import { useEffect, useMemo, useState } from 'react';
import { Server, Blocks, Clock, Zap, CheckCircle2, Globe } from 'lucide-react';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';
import { getChainConfig } from '@/lib/chains';
import { blockLink } from '@/lib/block-link';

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

function fmtTps(n: number): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

interface BenchmarkData {
  chainId: number;
  realtimeTps: number | null;
  maxTps: { value: number; block: number } | null;
  sustainedTps150: { value: number; fromBlock: number; toBlock: number } | null;
}

/**
 * Summary stat tiles for /stats (issue #479, T8).
 * Nodes (active/total) · Best Block · Avg Block Time · TPS (single-chain) ·
 * Avg Propagation · Last Committed · Networks — derived from the live
 * `nodes` payload and scoped to the selected network.
 *
 * #1217: TPS tile added next to Avg Block Time for single-chain views.
 * Values are clickable: explorer URL when available, else /stats/block page.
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

  // #1217: fetch benchmarks only for single-chain views.
  const [bm, setBm] = useState<BenchmarkData | null>(null);
  useEffect(() => {
    setBm(null);
    if (selected === 'all') { setBm(null); return; }
    let cancelled = false;
    fetch(`/api/v1/network/benchmarks?chainId=${selected}`)
      .then(r => r.json())
      .then(res => {
        if (cancelled || !res.success) return;
        const d = res.data;
        setBm({
          chainId: selected,
          realtimeTps: d.realtimeTps ?? null,
          maxTps: d.maxTps ?? null,
          sustainedTps150: d.sustainedTps150 ?? null,
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selected]);

  const scopedBm = bm?.chainId === selected ? bm : null;

  const explorerBaseUrl = selected !== 'all' ? (getChainConfig(selected).explorerBaseUrl ?? null) : null;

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

  // Column counts: TPS tile is inserted only for single-chain views.
  const hasTpsTile = selected !== 'all';
  const colClass = selected === 'all'
    ? 'lg:grid-cols-6'
    : hasTpsTile
    ? 'lg:grid-cols-6'
    : 'lg:grid-cols-5';

  return (
    <div className={`stats-summary-grid grid grid-cols-2 sm:grid-cols-3 gap-3 ${colClass}`}>
      {tiles.map(({ label, value, icon, badge, title }) => (
        <div
          key={label}
          title={title ?? (value === '—' ? 'No measurement is available. This is not a zero value.' : undefined)}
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

      {/* #1217: TPS tile — single-chain only, placed after Avg Block Time group */}
      {hasTpsTile && (
        <div className="card-xdc col-span-2 sm:col-span-1">
          <div className="flex items-center gap-2 mb-2 text-[var(--text-secondary)]">
            <Zap className="w-5 h-5" aria-hidden="true" />
            <span className="text-xs">TPS</span>
          </div>
          {!scopedBm ? (
            <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)]">—</div>
          ) : (
            <div className="space-y-1 min-w-0">
              {scopedBm.realtimeTps != null && (
                <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)] leading-none">
                  {fmtTps(scopedBm.realtimeTps)}
                  <span className="text-xs font-normal text-[var(--text-secondary)] ml-1">now</span>
                </div>
              )}
              {scopedBm.maxTps && (
                <div className="text-sm text-[var(--text-secondary)] truncate">
                  <a
                    href={blockLink(selected as number, scopedBm.maxTps.block, explorerBaseUrl)}
                    target={explorerBaseUrl ? '_blank' : '_self'}
                    rel={explorerBaseUrl ? 'noopener noreferrer' : undefined}
                    className="text-[var(--accent-blue)] hover:underline"
                    aria-label={`Max TPS ${fmtTps(scopedBm.maxTps.value)} at block ${scopedBm.maxTps.block.toLocaleString()}, view block details`}
                  >
                    {fmtTps(scopedBm.maxTps.value)} @ #{scopedBm.maxTps.block.toLocaleString()}
                  </a>
                </div>
              )}
              {scopedBm.sustainedTps150 && (
                <div className="text-xs text-[var(--text-secondary)] truncate">
                  <a
                    href={blockLink(selected as number, scopedBm.sustainedTps150.fromBlock, explorerBaseUrl)}
                    target={explorerBaseUrl ? '_blank' : '_self'}
                    rel={explorerBaseUrl ? 'noopener noreferrer' : undefined}
                    className="text-[var(--accent-blue)] hover:underline"
                    aria-label={`Sustained 150-block TPS ${fmtTps(scopedBm.sustainedTps150.value)} at blocks ${scopedBm.sustainedTps150.fromBlock.toLocaleString()} to ${scopedBm.sustainedTps150.toBlock.toLocaleString()}, view first block`}
                  >
                    {fmtTps(scopedBm.sustainedTps150.value)} · #{scopedBm.sustainedTps150.fromBlock.toLocaleString()}–{scopedBm.sustainedTps150.toBlock.toLocaleString()}
                  </a>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
