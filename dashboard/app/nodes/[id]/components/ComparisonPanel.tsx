'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { Layers, ChevronDown, ChevronUp, TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

interface ComparisonPanelProps {
  currentNodeId: string;
  currentNodeName: string;
}

interface FleetNode {
  id: string;
  name: string;
  blockHeight?: number;
  syncPercent?: number;
  peerCount?: number;
  status?: string;
  lastSeen?: string;
  state_scheme?: string;
  client_type?: string;
  network?: string;
}

interface ParsedNodeName {
  server: string;
  client: string;
  network: string;
  suffix: string;
  raw: string;
}

function parseNodeName(name: string): ParsedNodeName {
  // Pattern: {server}-{client}-{network}-{suffix}
  // Examples: xdc02-gp5-mainnet-109, prod-erigon-apothem-213, xdc01-nm-mainnet-125
  const parts = name.split('-');
  if (parts.length >= 4) {
    return {
      server: parts[0] ?? '',
      client: parts[1] ?? '',
      network: parts[2] ?? '',
      suffix: parts.slice(3).join('-'),
      raw: name,
    };
  } else if (parts.length === 3) {
    return { server: parts[0] ?? '', client: parts[1] ?? '', network: parts[2] ?? '', suffix: '', raw: name };
  } else if (parts.length === 2) {
    return { server: parts[0] ?? '', client: parts[1] ?? '', network: '', suffix: '', raw: name };
  }
  return { server: name, client: '', network: '', suffix: '', raw: name };
}

function getClientStyle(client: string): { bg: string; text: string; label: string } {
  const c = client.toLowerCase();
  if (c === 'gp5' || c === 'geth-pr5') return { bg: 'bg-sky-500/15', text: 'text-sky-400', label: 'GP5' };
  if (c === 'geth' || c === 'xdc') return { bg: 'bg-blue-500/15', text: 'text-blue-400', label: client?.toUpperCase() };
  if (c === 'erigon') return { bg: 'bg-orange-500/15', text: 'text-orange-400', label: 'Erigon' };
  if (c === 'nm' || c === 'nethermind') return { bg: 'bg-purple-500/15', text: 'text-purple-400', label: c === 'nm' ? 'NM' : 'Nethermind' };
  if (c === 'reth') return { bg: 'bg-green-500/15', text: 'text-green-400', label: 'Reth' };
  return { bg: 'bg-[var(--bg-input)]', text: 'text-[var(--text-secondary)]', label: client?.toUpperCase() || '?' };
}

function getNetworkStyle(network: string): { bg: string; text: string } {
  const n = network.toLowerCase();
  if (n === 'mainnet') return { bg: 'bg-blue-500/15', text: 'text-blue-400' };
  if (n === 'apothem' || n === 'testnet') return { bg: 'bg-purple-500/15', text: 'text-purple-400' };
  return { bg: 'bg-[var(--bg-input)]', text: 'text-[var(--text-secondary)]' };
}

function getNodeStatus(lastSeen?: string, statusStr?: string): 'healthy' | 'syncing' | 'offline' {
  if (statusStr === 'syncing') return 'syncing';
  if (!lastSeen) return 'offline';
  const diff = Date.now() - new Date(lastSeen).getTime();
  if (diff < 2 * 60 * 1000) return 'healthy';
  if (diff < 5 * 60 * 1000) return 'syncing';
  return 'offline';
}

function StatusDot({ status }: { status: 'healthy' | 'syncing' | 'offline' }) {
  const classes = {
    healthy: 'bg-[var(--success)]',
    syncing: 'bg-[var(--warning)] animate-pulse',
    offline: 'bg-[var(--critical)] animate-pulse',
  };
  return <span className={`inline-block w-2.5 h-2.5 rounded-full ${classes[status]}`} />;
}

function formatBlockHeight(n: number) {
  if (!n) return '—';
  return n.toLocaleString();
}

function BlockDelta({ current, other }: { current: number; other: number }) {
  if (!current || !other) return null;
  const delta = other - current;
  if (Math.abs(delta) < 10) return <span className="text-xs text-[var(--text-muted)]">≈ same</span>;
  const formatted = Math.abs(delta).toLocaleString();
  if (delta > 0) {
    return (
      <span className="flex items-center gap-0.5 text-xs text-[var(--success)]">
        <TrendingUp className="w-3 h-3" />+{formatted} ahead
      </span>
    );
  }
  return (
    <span className="flex items-center gap-0.5 text-xs text-[var(--critical)]">
      <TrendingDown className="w-3 h-3" />-{formatted} behind
    </span>
  );
}

function getBlockHeightColor(blockHeight: number, maxHeight: number): string {
  if (!blockHeight || !maxHeight) return 'text-[var(--text-secondary)]';
  const delta = maxHeight - blockHeight;
  if (delta <= 10) return 'text-[var(--success)]';
  if (delta <= 500) return 'text-[var(--warning)]';
  return 'text-[var(--critical)]';
}

function NodeCard({
  node,
  parsed,
  isCurrent,
  maxBlockHeight,
  currentBlockHeight,
}: {
  node: FleetNode;
  parsed: ParsedNodeName;
  isCurrent: boolean;
  maxBlockHeight: number;
  currentBlockHeight: number;
}) {
  const nodeStatus = getNodeStatus(node.lastSeen, node.status);
  const clientStyle = getClientStyle(parsed.client);
  const networkStyle = getNetworkStyle(parsed.network);
  const blockHeight = node.blockHeight ?? 0;
  // Recalculate sync % against real network tip
  const syncPct = maxBlockHeight > 0 ? Math.min(100, Math.round((blockHeight / maxBlockHeight) * 10000) / 100) : (node.syncPercent ?? 0);
  const stateScheme = node.state_scheme;
  const isPBSS = stateScheme === 'path';
  const blockColor = getBlockHeightColor(blockHeight, maxBlockHeight);

  return (
    <div
      className={`relative flex-shrink-0 w-56 rounded-xl p-4 border transition-all duration-300 bg-[var(--bg-hover)] ${
        isCurrent
          ? 'border-[var(--accent-blue)]/60 shadow-[0_0_16px_rgba(30,144,255,0.25)] ring-1 ring-[var(--accent-blue)]/30'
          : 'border-[var(--border-input)] hover:border-[var(--border-input)]'
      }`}
    >
      {isCurrent && (
        <span className="absolute -top-2 left-3 px-2 py-0.5 bg-[var(--accent-blue)] text-[var(--text-primary)] text-xs font-medium rounded-full">
          This Node
        </span>
      )}

      {/* Node name */}
      <Link
        href={`/nodes/${node.id}`}
        className="block text-sm font-medium text-[var(--text-primary)] hover:text-[var(--accent-blue)] transition-colors truncate mb-2"
        title={node.name}
      >
        {node.name}
      </Link>

      {/* Badges row */}
      <div className="flex items-center gap-1.5 flex-wrap mb-3">
        <span className={`px-1.5 py-0.5 text-xs font-medium rounded-xl ${clientStyle.bg} ${clientStyle.text}`}>
          {clientStyle.label}
        </span>
        {parsed.network && (
          <span className={`px-1.5 py-0.5 text-xs font-medium rounded-xl ${networkStyle.bg} ${networkStyle.text}`}>
            {parsed.network}
          </span>
        )}
        {stateScheme && (
          <span className={`px-1.5 py-0.5 text-xs font-medium rounded-xl ${isPBSS ? 'bg-purple-500/15 text-purple-400' : 'bg-green-500/15 text-green-400'}`}>
            {isPBSS ? 'PBSS' : 'HBSS'}
          </span>
        )}
        <StatusDot status={nodeStatus} />
      </div>

      {/* Block height */}
      <div className="mb-2">
        <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider mb-0.5">Block Height</div>
        <div className={`text-base font-medium font-mono ${blockColor}`}>
          {formatBlockHeight(blockHeight)}
        </div>
        {!isCurrent && currentBlockHeight > 0 && blockHeight > 0 && (
          <BlockDelta current={currentBlockHeight} other={blockHeight} />
        )}
      </div>

      {/* Sync progress */}
      <div className="mb-2">
        <div className="flex items-center justify-between text-xs text-[var(--text-muted)] uppercase tracking-wider mb-1">
          <span>Sync</span>
          <span>{syncPct.toFixed(1)}%</span>
        </div>
        <div className="h-1.5 bg-[var(--bg-input)] rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${syncPct >= 99.9 ? 'bg-[var(--success)]' : syncPct > 90 ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'}`}
            style={{ width: `${Math.min(100, syncPct)}%` }}
          />
        </div>
      </div>

      {/* Peer count */}
      <div className="flex items-center justify-between text-xs">
        <span className="text-[var(--text-muted)]">Peers</span>
        <span className={`font-mono font-medium ${(node.peerCount ?? 0) > 0 ? 'text-[var(--success)]' : 'text-[var(--critical)]'}`}>
          {node.peerCount ?? 0}
        </span>
      </div>
    </div>
  );
}

export default function ComparisonPanel({ currentNodeId, currentNodeName }: ComparisonPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [nodes, setNodes] = useState<FleetNode[]>([]);
  const [networkHeights, setNetworkHeights] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function fetchFleet() {
      try {
        const res = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const inner = data?.data ?? data;
        const allNodes: FleetNode[] = inner?.nodes ?? [];
        setNodes(allNodes);
        // Get real network tip from RPC (fetched by fleet API)
        const nh = inner?.networkHeights ?? {};
        setNetworkHeights(nh);
      } catch (e) {
        setError('Failed to load fleet data');
      } finally {
        setLoading(false);
      }
    }

    fetchFleet();
    const iv = setInterval(fetchFleet, 30000);
    return () => clearInterval(iv);
  }, []);

  const currentParsed = parseNodeName(currentNodeName);

  // Find the current node's block height from fleet data
  const currentFleetNode = nodes.find((n) => n.id === currentNodeId || n.name === currentNodeName);
  const currentBlockHeight = currentFleetNode?.blockHeight ?? 0;

  // Same server group
  const sameServerNodes = nodes.filter((n) => {
    if (!n.name) return false;
    const p = parseNodeName(n.name);
    return p.server === currentParsed.server;
  });

  // Same client, different network group (if enough nodes)
  const sameClientNodes = nodes.filter((n) => {
    if (!n.name) return false;
    const p = parseNodeName(n.name);
    return (
      p.client === currentParsed.client &&
      p.server === currentParsed.server &&
      p.network !== currentParsed.network &&
      p.network !== ''
    );
  });

  // Use real network tip from RPCs for color coding and sync %
  const mainnetTip = networkHeights['mainnet'] || 0;
  const apothemTip = networkHeights['apothem'] || 0;
  const getNetworkTip = (network: string) => network === 'apothem' ? apothemTip : mainnetTip;
  const maxBlockHeight = getNetworkTip(currentParsed.network);

  const hasComparisons = sameServerNodes.length > 1 || sameClientNodes.length > 0;

  if (loading) {
    return (
      <div className="card-xdc animate-pulse">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--bg-input)]" />
          <div className="h-5 bg-[var(--bg-input)] rounded-xl w-40" />
        </div>
      </div>
    );
  }

  if (error || !hasComparisons) {
    // Silently hide if no peers to compare or error loading
    return null;
  }

  return (
    <div className="card-xdc">
      {/* Header */}
      <button
        className="flex items-center justify-between w-full"
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
            <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          </div>
          <div className="text-left">
            <h2 className="text-base font-medium">Fleet Comparison</h2>
            <p className="text-xs text-[var(--text-muted)]">
              {sameServerNodes.length} node{sameServerNodes.length !== 1 ? 's' : ''} on server{' '}
              <span className="text-[var(--text-primary)] font-medium">{currentParsed.server}</span>
            </p>
          </div>
        </div>
        {expanded ? (
          <ChevronUp className="w-5 h-5 text-[var(--text-muted)]" />
        ) : (
          <ChevronDown className="w-5 h-5 text-[var(--text-muted)]" />
        )}
      </button>

      {expanded && (
        <div className="mt-5 space-y-6">
          {/* Same Server Group */}
          {sameServerNodes.length > 1 && (
            <div>
              <div className="text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider mb-3 flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-blue)]" />
                Same Server — {currentParsed.server}
              </div>
              {/* Horizontal scroll on mobile, grid on desktop */}
              <div className="flex gap-4 overflow-x-auto pb-2 md:grid md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 md:overflow-x-visible md:pb-0 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10">
                {sameServerNodes.map((n) => {
                  const parsed = parseNodeName(n.name);
                  const isCurrent = n.id === currentNodeId || n.name === currentNodeName;
                  return (
                    <NodeCard
                      key={n.id || n.name}
                      node={n}
                      parsed={parsed}
                      isCurrent={isCurrent}
                      maxBlockHeight={getNetworkTip(parsed.network)}
                      currentBlockHeight={currentBlockHeight}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* Same Client, Different Network */}
          {sameClientNodes.length > 0 && (
            <div>
              <div className="text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider mb-3 flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--purple)]" />
                Same Client ({currentParsed.client?.toUpperCase()}) — Cross Network
              </div>
              <div className="flex gap-4 overflow-x-auto pb-2 md:grid md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 md:overflow-x-visible md:pb-0 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-white/10">
                {/* Current node first */}
                {currentFleetNode && (
                  <NodeCard
                    key={currentFleetNode.id || currentFleetNode.name}
                    node={currentFleetNode}
                    parsed={currentParsed}
                    isCurrent={true}
                    maxBlockHeight={getNetworkTip(currentParsed.network)}
                    currentBlockHeight={currentBlockHeight}
                  />
                )}
                {sameClientNodes.map((n) => {
                  const parsed = parseNodeName(n.name);
                  return (
                    <NodeCard
                      key={n.id || n.name}
                      node={n}
                      parsed={parsed}
                      isCurrent={false}
                      maxBlockHeight={getNetworkTip(parsed.network)}
                      currentBlockHeight={currentBlockHeight}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
