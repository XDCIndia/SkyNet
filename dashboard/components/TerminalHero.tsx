'use client';

import { useMemo } from 'react';

interface TerminalNode {
  id: string;
  name: string;
  blockHeight: number;
  peerCount: number;
  syncPercent: number;
  status: string;
}

interface TerminalHeroProps {
  totalNodes: number;
  healthyNodes: number;
  syncingNodes: number;
  offlineNodes: number;
  healthScore: number;
  nodes: TerminalNode[];
  secondsAgo: number | null;
}

function getStatusState(node: TerminalNode): { symbol: string; color: string; label: string } {
  if (node.status === 'offline') return { symbol: '✗', color: 'var(--critical)', label: 'behind' };
  if (node.status === 'syncing') return { symbol: '⚠', color: 'var(--warning)', label: `syncing ${node.syncPercent.toFixed(0)}%` };
  if (node.syncPercent < 99) return { symbol: '⚠', color: 'var(--warning)', label: `syncing ${node.syncPercent.toFixed(0)}%` };
  return { symbol: '✓', color: 'var(--success)', label: 'synced' };
}

function formatPeers(peers: number): string {
  return `${peers} peer${peers === 1 ? '' : 's'}`;
}

/**
 * Terminal-style hero section for SkyNet v2 (Issue #77).
 *
 * Left column shows the network health headline and summary. Right column
 * renders a macOS-style terminal with live node output, syntax-highlighted
 * by sync state.
 */
export default function TerminalHero({
  totalNodes,
  healthyNodes,
  syncingNodes,
  offlineNodes,
  healthScore,
  nodes,
  secondsAgo,
}: TerminalHeroProps) {
  const displayNodes = useMemo(() => nodes.slice(0, 6), [nodes]);
  const syncedCount = displayNodes.filter(n => {
    const state = getStatusState(n);
    return state.label === 'synced';
  }).length;
  const syncingCount = displayNodes.filter(n => getStatusState(n).label.startsWith('syncing')).length;
  const behindCount = displayNodes.length - syncedCount - syncingCount;

  const healthColor = healthScore >= 90 ? 'var(--success)' : healthScore >= 70 ? 'var(--warning)' : 'var(--critical)';

  return (
    <section className="relative overflow-hidden rounded-card border border-[var(--border-card-new)] bg-[var(--surface)]/60 backdrop-blur-sm">
      {/* Background grid + breathing glow orb */}
      <div className="absolute inset-0 grid-pattern opacity-70" aria-hidden="true" />
      <div className="absolute -top-24 -right-24 w-96 h-96 rounded-full bg-[radial-gradient(circle,var(--accent-blue-glow)_0%,transparent_70%)] glow-orb" aria-hidden="true" />

      <div className="relative z-10 grid grid-cols-1 lg:grid-cols-2 gap-8 lg:gap-12 p-6 lg:p-10">
        {/* Left column: headline + summary */}
        <div className="flex flex-col justify-center space-y-6">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[var(--accent-blue)]/10 border border-[var(--accent-blue)]/20 mb-4">
              <span className="w-2 h-2 rounded-full bg-[var(--accent-blue)] animate-pulse" />
              <span className="text-xs font-medium text-[var(--accent-blue-light)] tracking-wide">LIVE FLEET</span>
            </div>
            <h1 className="text-2xl font-medium tracking-tight text-[var(--text-primary)] mb-3">
              SkyNet <span className="text-gradient-new">Network Health</span>
            </h1>
            <p className="text-[var(--text-secondary)] text-sm lg:text-base max-w-md">
              Real-time heartbeat for every registered node. Monitor block heights, peer counts, and sync progress across the fleet.
            </p>
          </div>

          <div className="grid grid-cols-3 gap-3 max-w-md">
            <div className="rounded-card bg-[var(--bg-hover)]/50 border border-[var(--border-subtle)] p-3">
              <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-1">Health</div>
              <div className="text-2xl font-mono-nums font-medium" style={{ color: healthColor }}>
                {healthScore}%
              </div>
            </div>
            <div className="rounded-card bg-[var(--bg-hover)]/50 border border-[var(--border-subtle)] p-3">
              <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-1">Nodes</div>
              <div className="text-2xl font-mono-nums font-medium text-[var(--text-primary)]">{totalNodes}</div>
            </div>
            <div className="rounded-card bg-[var(--bg-hover)]/50 border border-[var(--border-subtle)] p-3">
              <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-1">Updated</div>
              <div className="text-2xl font-mono-nums font-medium text-[var(--text-primary)]">
                {secondsAgo == null ? '—' : `${secondsAgo}s`}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-3 text-sm">
            <span className="inline-flex items-center gap-1.5 text-[var(--success)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)]" />
              {healthyNodes} healthy
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--warning)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--warning)]" />
              {syncingNodes} syncing
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--critical)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--critical)]" />
              {offlineNodes} offline
            </span>
          </div>
        </div>

        {/* Right column: macOS terminal */}
        <div className="flex flex-col justify-center">
          <div className="rounded-card overflow-hidden bg-[var(--deep)] border border-[var(--border-subtle)] shadow-2xl">
            {/* Terminal chrome */}
            <div className="flex items-center gap-2 px-4 py-3 bg-[var(--bg-hover)]/50 border-b border-[var(--border-subtle)]">
              <span className="w-3 h-3 rounded-full bg-[var(--terminal-red)]" />
              <span className="w-3 h-3 rounded-full bg-[var(--terminal-yellow)]" />
              <span className="w-3 h-3 rounded-full bg-[var(--terminal-green)]" />
              <span className="ml-auto text-xs text-[var(--text-muted)] font-mono">skynet — zsh</span>
            </div>

            {/* Terminal output */}
            <div className="p-4 font-mono text-xs leading-relaxed space-y-1 min-h-[240px]">
              <div className="text-[var(--text-primary)]">
                <span className="text-[var(--accent-blue)]">❯</span> skynet fleet status
              </div>
              <div className="text-[var(--text-muted)]">
                // querying {totalNodes} registered node{totalNodes === 1 ? '' : 's'}...
              </div>

              {displayNodes.length === 0 ? (
                <div className="text-[var(--text-muted)]">// waiting for node telemetry...</div>
              ) : (
                displayNodes.map(node => {
                  const state = getStatusState(node);
                  return (
                    <div key={node.id} className="flex items-center gap-3 whitespace-nowrap">
                      <span style={{ color: state.color, minWidth: 14 }}>{state.symbol}</span>
                      <span className="text-[var(--text-primary)] truncate" style={{ minWidth: 140, maxWidth: 180 }}>
                        {node.name}
                      </span>
                      <span className="text-[var(--text-secondary)]">
                        Block {node.blockHeight.toLocaleString().padStart(12, ' ')}
                      </span>
                      <span className="text-[var(--text-muted)]">
                        {formatPeers(node.peerCount).padStart(10, ' ')}
                      </span>
                      <span style={{ color: state.color }}>[{state.label}]</span>
                    </div>
                  );
                })
              )}

              {displayNodes.length > 0 && (
                <div className="text-[var(--text-muted)] pt-1">
                  // fleet health: {syncedCount}/{displayNodes.length} synced, {syncingCount}/{displayNodes.length} syncing, {behindCount}/{displayNodes.length} behind
                </div>
              )}

              <div className="pt-2 flex items-center gap-2">
                <span className="text-[var(--accent-blue)]">❯</span>
                <span className="w-2 h-4 bg-[var(--accent-blue)] animate-pulse" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
