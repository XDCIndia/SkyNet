'use client';

import { useState, useEffect, useMemo } from 'react';
import {
  Server,
  Cpu,
  HardDrive,
  Users,
  Activity,
  AlertTriangle,
  CheckCircle,
  RefreshCw,
  Layers
} from 'lucide-react';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import SectionLabel from '@/components/SectionLabel';
import DivergenceWatchdog from '@/components/DivergenceWatchdog';
import { ExecTable, type Percentiles } from '@/app/nodes/[id]/components/ExecMetricsPanel';
import { EmptyState, LoadingState } from '@/components/ui';
import { deriveNodeSource, nodeSourceInfo, presentAgentOnlyMetric } from '@/lib/node-source';

interface Node {
  id: string;
  name: string;
  client_type: string;
  latest_block: number;
  peer_count: number;
  is_syncing: boolean;
  sync_percent?: number;
  cpu_percent?: number;
  memory_percent?: number;
  status: string;
  last_heartbeat: string;
  /** Refs #852/#837/#814: true iff this node has a skynet.api_keys row (agent-managed, not an ethstats peer). See lib/node-source.ts. */
  has_api_key?: boolean;
}

interface GroupedNodes {
  [serverName: string]: {
    [clientType: string]: Node | null;
  };
}

const CLIENT_TYPES = ['geth', 'erigon', 'nethermind', 'reth'];
const CLIENT_LABELS: { [key: string]: string } = {
  geth: 'Geth (GP5)',
  erigon: 'Erigon',
  nethermind: 'Nethermind',
  reth: 'Reth'
};

/** #1174: fleet Mgas/s and execution-ms p50/p95 per client, from agent log samples. */
function ClientExecPanel() {
  const [rows, setRows] = useState<Percentiles[]>([]);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch('/api/v1/network/exec-metrics?hours=24', { cache: 'no-store', signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setRows(j?.data?.clients ?? []))
      .catch(() => {});
    return () => ctrl.abort();
  }, []);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Block processing by client" className="card-xdc mt-6">
      <h2 className="text-base font-medium mb-3">Block processing by client (24h)</h2>
      <ExecTable title="Mgas/s and execution time" rows={rows} />
    </section>
  );
}

export default function MultiClientPage() {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Initialized to null to avoid SSR/client hydration mismatch (#462);
  // populated by fetchNodes() on mount.
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // Accepts an AbortSignal so overlapping polls can't race — stale responses
  // are discarded (#462).
  const fetchNodes = async (signal?: AbortSignal) => {
    try {
      setLoading(true);
      const res = await fetch('/api/v1/nodes?limit=100', { signal });
      if (!res.ok) throw new Error('Failed to fetch nodes');
      const data = await res.json();
      // A newer fetch (or unmount) superseded this one — drop the result.
      if (signal?.aborted) return;
      if (data.success) {
        setNodes(data.nodes || []);
        setLastUpdated(new Date());
        setError(null);
      } else {
        throw new Error(data.error || 'Failed to fetch nodes');
      }
    } catch (err: any) {
      if (signal?.aborted) return;
      setError(err.message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    const load = () => fetchNodes(controller.signal);
    load();
    const interval = setInterval(load, 30000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, []);

  // Group nodes by server (extract server prefix from name like "xdc01-gp5" -> "xdc01")
  const groupedNodes: GroupedNodes = useMemo(() => {
    const grouped: GroupedNodes = {};
    
    nodes.forEach(node => {
      // Extract server name (e.g., "xdc01" from "xdc01-gp5" or "xdc01.erigon")
      const serverMatch = node.name.match(/^([a-zA-Z0-9]+)[-.]/);
      const serverName = serverMatch ? (serverMatch[1] ?? node.name) : node.name;

      if (!grouped[serverName]) {
        grouped[serverName] = {};
      }

      const clientType = node.client_type?.toLowerCase() || 'unknown';
      // Map client types
      let normalizedType = clientType;
      if (clientType.includes('geth') || clientType === 'xdc') normalizedType = 'geth';
      else if (clientType.includes('erigon')) normalizedType = 'erigon';
      else if (clientType.includes('nethermind') || clientType === 'nm') normalizedType = 'nethermind';
      else if (clientType.includes('reth')) normalizedType = 'reth';

      if (CLIENT_TYPES.includes(normalizedType)) {
        grouped[serverName]![normalizedType] = node;
      }
    });
    
    return grouped;
  }, [nodes]);

  // Client health matrix — one card per client type, aggregated across the
  // whole fleet (not scoped to a single server). Computed client-side from
  // the nodes already fetched for the per-server tables above; no extra
  // request needed. Satisfies the "side-by-side client cards" / "client
  // health matrix" asks from #107 without duplicating divergence-detection
  // logic that already lives in DivergenceWatchdog.
  const clientHealthMatrix = useMemo(() => {
    const byType = new Map<string, { total: number; healthy: number; warning: number; critical: number; maxHeight: number }>();
    CLIENT_TYPES.forEach(type => byType.set(type, { total: 0, healthy: 0, warning: 0, critical: 0, maxHeight: 0 }));

    nodes.forEach(node => {
      const clientType = node.client_type?.toLowerCase() || 'unknown';
      let normalizedType = clientType;
      if (clientType.includes('geth') || clientType === 'xdc') normalizedType = 'geth';
      else if (clientType.includes('erigon')) normalizedType = 'erigon';
      else if (clientType.includes('nethermind') || clientType === 'nm') normalizedType = 'nethermind';
      else if (clientType.includes('reth')) normalizedType = 'reth';

      const entry = byType.get(normalizedType);
      if (!entry) return; // client type outside the tracked set

      entry.total += 1;
      if (node.status === 'healthy') entry.healthy += 1;
      else if (node.status === 'warning') entry.warning += 1;
      else entry.critical += 1;
      if (node.latest_block && node.latest_block > entry.maxHeight) entry.maxHeight = node.latest_block;
    });

    return CLIENT_TYPES.map(type => ({ clientType: type, ...byType.get(type)! }));
  }, [nodes]);

  // Calculate block height differences for a server group
  const getBlockHeightStats = (clients: { [clientType: string]: Node | null }) => {
    const heights: number[] = [];
    CLIENT_TYPES.forEach(type => {
      const node = clients[type];
      if (node?.latest_block) {
        heights.push(node.latest_block);
      }
    });
    
    if (heights.length < 2) return { max: 0, min: 0, diff: 0 };
    
    const max = Math.max(...heights);
    const min = Math.min(...heights);
    return { max, min, diff: max - min };
  };

  const formatNumber = (num: number | null | undefined) => {
    if (num === null || num === undefined) return '-';
    return num.toLocaleString();
  };

  const getBlockHeightClass = (height: number | null, diff: number) => {
    if (!height) return 'text-[var(--text-secondary)]';
    if (diff > 100) return 'text-red-500 font-medium';
    if (diff > 10) return 'text-yellow-500';
    return 'text-green-500';
  };

  const getHealthIcon = (diff: number) => {
    if (diff > 100) return <AlertTriangle className="w-5 h-5 text-red-500" />;
    if (diff > 10) return <AlertTriangle className="w-5 h-5 text-yellow-500" />;
    return <CheckCircle className="w-5 h-5 text-green-500" />;
  };

  return (
    <div className="p-6 max-w-[1600px] mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <div className="mb-1">
            <SectionLabel label="multi-client" />
          </div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-2">
            <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
            Multi-Client Comparison
          </h1>
          <p className="text-[var(--text-secondary)] mt-1">
            Compare metrics across different XDC clients on the same servers
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-[var(--text-muted)] font-mono-nums">
            Last updated: {lastUpdated ? lastUpdated.toLocaleTimeString() : '—'}
          </span>
          <button
            onClick={() => fetchNodes()}
            disabled={loading}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl hover:bg-[var(--accent-blue)]/90 disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div className="mb-6 p-4 bg-red-500/10 border border-red-500/30 rounded-xl text-red-500">
          {error}
        </div>
      )}

      {/* Block hash comparison — reuses the fleet-wide divergence watchdog
          (services/background-jobs.ts BlockHashDivergenceDetector) instead of
          re-deriving hash agreement here; "View details" links to the full
          /network/consensus breakdown. */}
      <DivergenceWatchdog />

      {/* Client Health Matrix — side-by-side card per client type */}
      <div className="mb-3">
        <SectionLabel label="client health matrix" />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
        {clientHealthMatrix.map(client => (
          <div key={client.clientType} className="card-xdc">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-medium text-[var(--text-primary)]">
                {CLIENT_LABELS[client.clientType]}
              </span>
              {client.total === 0 ? (
                <span className="w-3 h-3 rounded-full bg-[var(--bg-hover)]" aria-label="no nodes reporting" />
              ) : client.critical > 0 ? (
                <span className="w-3 h-3 rounded-full bg-red-500" aria-label="critical" />
              ) : client.warning > 0 ? (
                <span className="w-3 h-3 rounded-full bg-yellow-500" aria-label="warning" />
              ) : (
                <span className="w-3 h-3 rounded-full bg-green-500" aria-label="healthy" />
              )}
            </div>
            {client.total === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No nodes reporting</p>
            ) : (
              <>
                <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                  {client.healthy} <span className="text-sm text-[var(--text-muted)]">/ {client.total}</span>
                </p>
                <p className="text-xs text-[var(--text-muted)] mt-1">healthy nodes</p>
                <p className="text-xs text-[var(--text-tertiary)] font-mono-nums mt-2">
                  best height #{formatNumber(client.maxHeight)}
                </p>
              </>
            )}
          </div>
        ))}
      </div>

      {/* Legend */}
      <div className="mb-6 flex flex-wrap items-center gap-4 text-sm">
        <span className="text-[var(--text-muted)]">Block height difference:</span>
        <div className="flex items-center gap-2">
          <div className="w-3 h-3 rounded-full bg-green-500" />
          <span className="text-[var(--text-secondary)]">≤ 10 blocks (healthy)</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-3 h-3 rounded-full bg-yellow-500" />
          <span className="text-[var(--text-secondary)]">11-100 blocks (warning)</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-3 h-3 rounded-full bg-red-500" />
          <span className="text-[var(--text-secondary)]">&gt; 100 blocks (critical)</span>
        </div>
      </div>

      {/* Comparison Tables */}
      {Object.keys(groupedNodes).length === 0 ? (
        loading ? (
          <LoadingState variant="skeleton" rows={3} height={160} />
        ) : (
          <EmptyState
            icon={<Layers className={ICON_EMPTY} />}
            title="No nodes found with matching client types"
            description="Nodes report their client type via the heartbeat payload. Register a node to start comparing clients."
            action={{ label: 'Register a node', href: '/register' }}
          />
        )
      ) : (
        <div className="space-y-8">
          {Object.entries(groupedNodes).map(([serverName, clients]) => {
            const { diff } = getBlockHeightStats(clients);
            const hasMultipleClients = Object.values(clients).filter(Boolean).length >= 2;
            
            return (
              <div key={serverName} className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] overflow-hidden">
                {/* Server Header */}
                <div className="px-6 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Server className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                    <h2 className="text-base font-medium text-[var(--text-primary)]">{serverName}</h2>
                    <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs text-[var(--text-muted)]">
                      {Object.values(clients).filter(Boolean).length} clients
                    </span>
                  </div>
                  {hasMultipleClients && (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-[var(--text-secondary)]">Height diff:</span>
                      <span className={`text-sm font-medium font-mono-nums ${diff > 100 ? 'text-red-500' : diff > 10 ? 'text-yellow-500' : 'text-green-500'}`}>
                        {diff.toLocaleString()} blocks
                      </span>
                      {getHealthIcon(diff)}
                    </div>
                  )}
                </div>

                {/* Metrics Table */}
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="bg-[var(--bg-hover)]">
                        <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider sticky left-0 bg-[var(--bg-hover)]">
                          Metric
                        </th>
                        {CLIENT_TYPES.map(type => (
                          <th key={type} className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider min-w-[140px]">
                            {CLIENT_LABELS[type]}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {/* Block Height */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)]">
                          Block Height
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              <span className={`font-mono-nums ${getBlockHeightClass(node?.latest_block ?? null, diff)}`}>
                                {formatNumber(node?.latest_block)}
                              </span>
                            </td>
                          );
                        })}
                      </tr>

                      {/* Peers */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)] flex items-center gap-2">
                          <Users className="w-4 h-4" />
                          Peers
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          const peers = node?.peer_count;
                          const peerClass = peers === null || peers === undefined 
                            ? 'text-[var(--text-secondary)]' 
                            : peers < 5 
                              ? 'text-red-500' 
                              : peers < 10 
                                ? 'text-yellow-500' 
                                : 'text-green-500';
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              <span className={`font-mono-nums ${peerClass}`}>
                                {formatNumber(peers)}
                              </span>
                            </td>
                          );
                        })}
                      </tr>

                      {/* Sync % */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)] flex items-center gap-2">
                          <Activity className="w-4 h-4" />
                          Sync %
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          const sync = node?.sync_percent;
                          const isSyncing = node?.is_syncing;
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              {node ? (
                                <span className={`font-mono-nums ${isSyncing ? 'text-yellow-500' : sync === 100 ? 'text-green-500' : 'text-[var(--text-secondary)]'}`}>
                                  {isSyncing ? (sync ? `${sync.toFixed(1)}%` : 'Syncing...') : '100%'}
                                </span>
                              ) : (
                                <span className="text-[var(--text-secondary)]">-</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>

                      {/* CPU % — refs #852/#837/#814: agent-only metric. An
                          ethstats-discovered peer (no api_keys row) reads as
                          '—' with a "not applicable" tooltip, never 0%/'-'
                          indistinguishable from a managed node with no
                          sample yet. */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)] flex items-center gap-2">
                          <Cpu className="w-4 h-4" />
                          CPU %
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          const source = deriveNodeSource(Boolean(node?.has_api_key));
                          const cpu = presentAgentOnlyMetric(source, node?.cpu_percent, (v) => `${v.toFixed(1)}%`);
                          const cpuClass = cpu.availability !== 'value'
                            ? 'text-[var(--text-secondary)]'
                            : (node!.cpu_percent as number) > 80
                              ? 'text-red-500'
                              : (node!.cpu_percent as number) > 50
                                ? 'text-yellow-500'
                                : 'text-green-500';
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              <span className={`font-mono-nums ${cpuClass}`} title={cpu.tooltip || undefined}>
                                {cpu.display}
                              </span>
                            </td>
                          );
                        })}
                      </tr>

                      {/* Memory % — same agent-only N/A treatment as CPU above. */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)] flex items-center gap-2">
                          <HardDrive className="w-4 h-4" />
                          RAM %
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          const source = deriveNodeSource(Boolean(node?.has_api_key));
                          const mem = presentAgentOnlyMetric(source, node?.memory_percent, (v) => `${v.toFixed(1)}%`);
                          const memClass = mem.availability !== 'value'
                            ? 'text-[var(--text-secondary)]'
                            : (node!.memory_percent as number) > 90
                              ? 'text-red-500'
                              : (node!.memory_percent as number) > 70
                                ? 'text-yellow-500'
                                : 'text-green-500';
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              <span className={`font-mono-nums ${memClass}`} title={mem.tooltip || undefined}>
                                {mem.display}
                              </span>
                            </td>
                          );
                        })}
                      </tr>

                      {/* Source — refs #852/#837/#814: which of these
                          per-client rows are agent-managed vs ethstats
                          peers, so the CPU/RAM N/A above is explained
                          in-context rather than left to guesswork. */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)]">
                          Source
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          if (!node) {
                            return (
                              <td key={type} className="px-4 py-3 text-center text-[var(--text-secondary)]">-</td>
                            );
                          }
                          const info = nodeSourceInfo(deriveNodeSource(Boolean(node.has_api_key)));
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              <span
                                className="inline-flex items-center px-2 py-0.5 rounded-xl text-xs border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                                title={info.description}
                              >
                                {info.label}
                              </span>
                            </td>
                          );
                        })}
                      </tr>

                      {/* Status */}
                      <tr>
                        <td className="px-4 py-3 text-sm font-medium text-[var(--text-secondary)] sticky left-0 bg-[var(--bg-card)]">
                          Status
                        </td>
                        {CLIENT_TYPES.map(type => {
                          const node = clients[type];
                          const status = node?.status;
                          return (
                            <td key={type} className="px-4 py-3 text-center">
                              {node ? (
                                <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs ${
                                  status === 'healthy' 
                                    ? 'bg-green-500/20 text-green-500' 
                                    : status === 'warning'
                                      ? 'bg-yellow-500/20 text-yellow-500'
                                      : 'bg-red-500/20 text-red-500'
                                }`}>
                                  {status || 'unknown'}
                                </span>
                              ) : (
                                <span className="text-[var(--text-secondary)] text-xs">-</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <ClientExecPanel />
    </div>
  );
}
