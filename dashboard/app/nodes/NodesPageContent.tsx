'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useI18n } from '@/components/I18nProvider';
import { useSearchParams, useRouter } from 'next/navigation';
import { 
  Server, 
  RefreshCw, 
  TrendingUp, 
  TrendingDown,
  Activity,
  Zap,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Cpu,
  HardDrive,
  MemoryStick,
  Wifi,
  Search,
  ArrowUpDown,
  LayoutGrid,
  Table2,
} from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import ClientDistributionChart from '@/components/ClientDistributionChart';
import NetworkFilter from '@/components/NetworkFilter';
import { DashboardPageSkeleton } from '@/components/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui';
import type { SkyNetNode, FleetStatus } from '@/lib/types';
import { getClientDisplayName } from '@/lib/formatters';
import { ICON_EMPTY } from '@/lib/design-tokens';
import {
  deriveNodeSource,
  nodeSourceInfo,
  presentAgentOnlyMetric,
  countNodesBySource,
} from '@/lib/node-source';

// Issue #98: exported helpers for unit testing
export function getScoreGrade(node: Pick<SkyNetNode, 'status' | 'syncPercent' | 'peerCount'>): string {
  if (node.status === 'offline') return 'F';
  if (node.syncPercent >= 99 && node.peerCount >= 5) return 'A';
  if (node.syncPercent >= 95 && node.peerCount >= 3) return 'B';
  if (node.syncPercent >= 90) return 'C';
  if (node.syncPercent >= 50) return 'D';
  return 'F';
}

export function getClientBadge(clientType: string, clientVersion?: string) {
  const ct = clientType.toLowerCase();
  const cv = (clientVersion || '').toLowerCase();
  if (ct === 'gp5' || ct === 'geth-pr5' || (ct.includes('geth') && (cv.includes('v2.6.') || cv.includes('xdc/v2.')))) {
    return { icon: '🔹', label: ct === 'gp5' || ct === 'geth-pr5' ? 'GP5' : 'v2.6.8', color: 'var(--accent-blue)', bg: 'rgba(30,144,255,0.15)' };
  }
  if (ct.includes('erigon')) return { icon: '🟠', label: 'Erigon', color: 'var(--warning)', bg: 'rgba(245,158,11,0.15)' };
  if (ct.includes('nethermind') || ct === 'nm') return { icon: '🟣', label: 'NM', color: 'var(--purple)', bg: 'rgba(139,92,246,0.15)' };
  if (ct.includes('reth')) return { icon: '🟢', label: 'Reth', color: 'var(--success)', bg: 'rgba(16,185,129,0.15)' };
  return { icon: '⬜', label: getClientDisplayName(clientType, clientVersion), color: 'var(--text-secondary)', bg: 'rgba(107,114,128,0.15)' };
}

/**
 * SkyNet Nodes Page Content Component
 * Displays fleet overview with stats, client distribution, network filter, and node cards
 * Auto-refreshes every 30 seconds
 */
export default function NodesPageContent() {
  const { t: tr } = useI18n();
  const router = useRouter();
  const [nodes, setNodes] = useState<SkyNetNode[]>([]);
  const searchParams = useSearchParams();
  const [fleetStatus, setFleetStatus] = useState<FleetStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterNetwork, setFilterNetwork] = useState(() => searchParams.get('network') || 'all');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  // Issue #98: search, filters, sort, view toggle
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'syncing' | 'offline'>('all');
  const [clientFilter, setClientFilter] = useState<string>('all');
  const [sortField, setSortField] = useState<'blockHeight' | 'peers' | 'syncPercent' | 'lastSeen'>('blockHeight');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  // Sync filter to URL
  useEffect(() => {
    const params = new URLSearchParams();
    if (filterNetwork !== 'all') params.set('network', filterNetwork);
    const qs = params.toString();
    window.history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
  }, [filterNetwork]);

  // Fetch fleet status
  const fetchFleetStatus = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
      
      if (!res.ok) {
        throw new Error(`Failed to fetch: ${res.status} ${res.statusText}`);
      }
      
      const data = await res.json();
      
      if (!data.success) {
        throw new Error(data.error || 'Failed to fetch fleet status');
      }
      
      const apiNodes = data.data?.nodes || [];
      
      // Map API response to SkyNetNode interface
      const mappedNodes: SkyNetNode[] = apiNodes.map((node: any) => ({
        id: node.id || '',
        name: node.name || 'Unknown',
        status: node.status || 'offline',
        clientType: node.clientType || node.client_type || 'unknown',
        clientVersion: node.clientVersion || node.client_version || 'Unknown',
        blockHeight: node.blockHeight || 0,
        peerCount: node.peerCount || 0,
        syncPercent: node.syncPercent ?? 0,
        network: node.network || 'mainnet',
        region: node.region || 'unknown',
        lastSeen: node.lastSeen || new Date().toISOString(),
        uptime: node.uptime || 0,
        // Refs #852/#837/#814: preserve null (never coerce to 0) — the API
        // route (app/api/v1/fleet/status/route.ts) already stopped defaulting
        // these to 0, and collapsing them back here would recreate the exact
        // "0% looks healthy" ambiguity this change fixes.
        cpuPercent: node.cpuPercent ?? null,
        memoryPercent: node.memoryPercent ?? null,
        diskPercent: node.diskPercent ?? null,
        hasApiKey: Boolean(node.hasApiKey),
        ipv4: node.ipv4 || node.host || undefined,
        ipv6: node.ipv6 || undefined,
        networkHeight: node.networkHeight || undefined,
        peakBlock: node.peakBlock || undefined,
        dockerImage: node.dockerImage || node.docker_image || undefined,
        startupParams: node.startupParams || node.startup_params || undefined,
        stateScheme: node.stateScheme || node.state_scheme || undefined,
        prevBlock: node.prevBlock || undefined,
        blockDiff: node.blockDiff || undefined,
        os: node.os || node.os_type,
        osType: node.osType || node.os_type,
        healthScore: node.healthScore ?? 0,
        syncStartedAt: node.syncStartedAt || node.sync_started_at || undefined,
        syncCompletedAt: node.syncCompletedAt || node.sync_completed_at || undefined,
        syncDurationSeconds: node.syncDurationSeconds ?? node.sync_duration_seconds ?? undefined,
        syncStartBlock: node.syncStartBlock ?? node.sync_start_block ?? undefined,
        syncTargetBlock: node.syncTargetBlock ?? node.sync_target_block ?? undefined,
      }));
      
      setNodes(mappedNodes);
      
      // Calculate fleet status
      const fleetMaxBlock = Math.max(...mappedNodes.map(n => n.blockHeight), 0);
      const healthyCount = mappedNodes.filter(n => n.status === 'healthy').length;
      const syncingCount = mappedNodes.filter(n => n.status === 'syncing').length;
      const offlineCount = mappedNodes.filter(n => n.status === 'offline').length;
      
      // Calculate client distribution
      const clientCounts: Record<string, number> = {};
      mappedNodes.forEach(node => {
        const client = node.clientType.toLowerCase();
        clientCounts[client] = (clientCounts[client] || 0) + 1;
      });
      
      const clientColors: Record<string, string> = {
        geth: 'var(--accent-blue)', 'geth-pr5': 'var(--accent-blue)',
        nethermind: 'var(--success)',
        erigon: 'var(--warning)',
        xdc: 'var(--accent-blue)',
        unknown: 'var(--text-secondary)',
      };
      const clientDisplayNames: Record<string, string> = {
        geth: 'Geth', 'geth-pr5': 'GP5', nethermind: 'Nethermind', erigon: 'Erigon', reth: 'Reth', xdc: 'XDC', unknown: 'Unknown',
      };
      
      const clientDistribution = Object.entries(clientCounts).map(([type, count]) => ({
        type: clientDisplayNames[type] || type,
        count,
        color: clientColors[type] || 'var(--text-secondary)',
        percentage: (count / mappedNodes.length) * 100,
      }));
      
      setFleetStatus({
        totalNodes: mappedNodes.length,
        healthyNodes: healthyCount,
        syncingNodes: syncingCount,
        offlineNodes: offlineCount,
        fleetMaxBlock,
        clientDistribution,
        // Refs #852/#837/#814 — see the field doc on FleetStatus.
        nodeSourceCounts: countNodesBySource(mappedNodes.map(n => ({ hasApiKey: n.hasApiKey }))),
      });
      
      setLastUpdated(new Date());
    } catch (err) {
      console.error('Error fetching fleet status:', err);
      setError(err instanceof Error ? err.message : 'Failed to fetch fleet status');
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial fetch
  useEffect(() => {
    fetchFleetStatus();
  }, [fetchFleetStatus]);

  // Auto-refresh every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      fetchFleetStatus();
    }, 30000);
    
    return () => clearInterval(interval);
  }, [fetchFleetStatus]);

  // Issue #98: search, filter, sort
  const filteredNodes = useMemo(() => {
    let result = [...nodes];

    if (filterNetwork !== 'all') {
      result = result.filter(node => node.network === filterNetwork);
    }

    const query = searchQuery.trim().toLowerCase();
    if (query) {
      result = result.filter(node =>
        node.name.toLowerCase().includes(query) ||
        (node.ipv4 || '').toLowerCase().includes(query) ||
        node.clientType.toLowerCase().includes(query)
      );
    }

    if (statusFilter !== 'all') {
      result = result.filter(node => node.status === statusFilter);
    }

    if (clientFilter !== 'all') {
      result = result.filter(node => node.clientType.toLowerCase() === clientFilter.toLowerCase());
    }

    result.sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'blockHeight':
          comparison = a.blockHeight - b.blockHeight;
          break;
        case 'peers':
          comparison = a.peerCount - b.peerCount;
          break;
        case 'syncPercent':
          comparison = a.syncPercent - b.syncPercent;
          break;
        case 'lastSeen':
          comparison = new Date(a.lastSeen).getTime() - new Date(b.lastSeen).getTime();
          break;
      }
      return sortDirection === 'asc' ? comparison : -comparison;
    });

    return result;
  }, [nodes, filterNetwork, searchQuery, statusFilter, clientFilter, sortField, sortDirection]);

  // Stats based on filtered nodes
  const stats = useMemo(() => {
    const healthy = filteredNodes.filter(n => n.status === 'healthy').length;
    const syncing = filteredNodes.filter(n => n.status === 'syncing').length;
    const offline = filteredNodes.filter(n => n.status === 'offline').length;
    const avgSyncPercent = filteredNodes.length > 0
      ? filteredNodes.reduce((sum, n) => sum + n.syncPercent, 0) / filteredNodes.length
      : 0;
    
    return {
      total: filteredNodes.length,
      healthy,
      syncing,
      offline,
      avgSyncPercent,
    };
  }, [filteredNodes]);

  // Get status badge color
  const getStatusColor = (status: string) => {
    switch (status) {
      case 'healthy':
        return 'bg-[rgba(16,185,129,0.15)] text-[var(--success)] border-[rgba(16,185,129,0.3)]';
      case 'syncing':
        return 'bg-[rgba(245,158,11,0.15)] text-[var(--warning)] border-[rgba(245,158,11,0.3)]';
      case 'offline':
        return 'bg-[rgba(239,68,68,0.15)] text-[var(--critical)] border-[rgba(239,68,68,0.3)]';
      default:
        return 'bg-[rgba(107,114,128,0.15)] text-[var(--text-secondary)] border-[rgba(107,114,128,0.3)]';
    }
  };

  // Get resource usage color (green <50%, yellow 50-80%, red >80%)
  const getResourceColor = (value: number): string => {
    if (value < 50) return 'var(--success)';
    if (value < 80) return 'var(--warning)';
    return 'var(--critical)';
  };

  // Get OS icon based on OS type
  const getOSIcon = (osType?: string): string => {
    if (!osType) return '🐧';
    const os = osType.toLowerCase();
    if (os.includes('darwin') || os.includes('mac')) return '🍎';
    if (os.includes('win')) return '🪟';
    return '🐧'; // Default to Linux
  };

  // Format duration from seconds
  const formatDuration = (seconds: number): string => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  };

  // Format a timestamp as "Apr 18, 2:30 PM"
  const formatDateTime = (timestamp: string): string => {
    return new Date(timestamp).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  };

  // Format time ago
  const formatTimeAgo = (timestamp: string): string => {
    const diff = Date.now() - new Date(timestamp).getTime();
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    
    if (hours > 0) return `${hours}h ago`;
    if (minutes > 0) return `${minutes}m ago`;
    return 'just now';
  };

  if (loading) {
    // #83: a bare centered spinner previously replaced the whole page,
    // including the sidebar/header chrome DashboardLayout provides — the nav
    // disappeared during every load. Rendering the skeleton inside
    // DashboardLayout keeps navigation present and approximates the loaded
    // page's stat-tiles + list layout instead of a content-free spinner.
    return (
      <DashboardLayout>
        <DashboardPageSkeleton />
      </DashboardLayout>
    );
  }

  if (error) {
    return (
      <DashboardLayout>
        <ErrorState
          title="Failed to Load Fleet Status"
          message={error}
          onRetry={() => {
            setLoading(true);
            fetchFleetStatus();
          }}
        />
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)]">{tr('nodes.title')}</h1>
          <p className="text-sm text-[var(--text-secondary)] mt-1">
            {tr('nodes.subtitle')}
            {lastUpdated && (
              <span className="ml-2">
                • Last updated {formatTimeAgo(lastUpdated.toISOString())}
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <NetworkFilter value={filterNetwork} onChange={setFilterNetwork} />
          <button
            onClick={fetchFleetStatus}
            className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--accent-blue)] text-[var(--text-primary)] hover:bg-[var(--accent-blue)]/90 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            {tr('common.refresh')}
          </button>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
          <div className="flex items-center gap-3 mb-2">
            <Server className="w-5 h-5 text-[var(--accent-blue)]" />
            <span className="text-sm text-[var(--text-secondary)]">{tr('common.totalNodes')}</span>
          </div>
          <div className="text-2xl font-medium text-[var(--text-primary)]">{stats.total}</div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
          <div className="flex items-center gap-3 mb-2">
            <CheckCircle2 className="w-5 h-5 text-[var(--success)]" />
            <span className="text-sm text-[var(--text-secondary)]">{tr('common.healthy')}</span>
          </div>
          <div className="text-2xl font-medium text-[var(--success)]">{stats.healthy}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            {stats.total > 0 ? ((stats.healthy / stats.total) * 100).toFixed(1) : 0}% of fleet
          </div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
          <div className="flex items-center gap-3 mb-2">
            <Activity className="w-5 h-5 text-[var(--warning)]" />
            <span className="text-sm text-[var(--text-secondary)]">{tr('common.syncing')}</span>
          </div>
          <div className="text-2xl font-medium text-[var(--warning)]">{stats.syncing}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            Avg: {stats.avgSyncPercent.toFixed(1)}% synced
          </div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
          <div className="flex items-center gap-3 mb-2">
            <AlertTriangle className="w-5 h-5 text-[var(--critical)]" />
            <span className="text-sm text-[var(--text-secondary)]">{tr('common.offline')}</span>
          </div>
          <div className="text-2xl font-medium text-[var(--critical)]">{stats.offline}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            {stats.total > 0 ? ((stats.offline / stats.total) * 100).toFixed(1) : 0}% of fleet
          </div>
        </div>
      </div>

      {/* Client Distribution Chart */}
      {fleetStatus && fleetStatus.clientDistribution.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
            <h3 className="text-base font-medium text-[var(--text-primary)] mb-4">{tr('nodes.clientDistribution')}</h3>
            <ClientDistributionChart
              data={fleetStatus.clientDistribution}
              total={stats.total}
            />
          </div>

          {/* Fleet Max Block */}
          <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
            <h3 className="text-base font-medium text-[var(--text-primary)] mb-4">{tr('nodes.fleetStatus')}</h3>
            <div className="space-y-4">
              <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--bg-active)]">
                <div className="flex items-center gap-2">
                  <Zap className="w-5 h-5 text-[var(--accent-blue)]" />
                  <span className="text-sm text-[var(--text-primary)]">Max Block Height</span>
                </div>
                <span className="text-base font-medium font-mono text-[var(--accent-blue)]">
                  {fleetStatus.fleetMaxBlock.toLocaleString()}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-xl bg-[rgba(16,185,129,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Healthy Nodes</div>
                  <div className="text-base font-medium text-[var(--success)]">
                    {fleetStatus.healthyNodes}
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-[rgba(245,158,11,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Syncing Nodes</div>
                  <div className="text-base font-medium text-[var(--warning)]">
                    {fleetStatus.syncingNodes}
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-[rgba(239,68,68,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Offline Nodes</div>
                  <div className="text-base font-medium text-[var(--critical)]">
                    {fleetStatus.offlineNodes}
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-[rgba(107,114,128,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Total Nodes</div>
                  <div className="text-base font-medium text-[var(--text-primary)]">
                    {fleetStatus.totalNodes}
                  </div>
                  {fleetStatus.nodeSourceCounts && (
                    // Refs #852/#837/#814: "Total Nodes" mixes agent-managed
                    // nodes and ethstats-discovered peers — say so, rather
                    // than let a bare count imply one uniform, fully-
                    // instrumented fleet.
                    <div
                      className="text-xs text-[var(--text-secondary)] mt-0.5"
                      title="Managed nodes have a SkyNet API key and report host metrics (disk, CPU, memory). Peers are ethstats-discovered network participants with no agent — host metrics are not applicable for them."
                    >
                      {fleetStatus.nodeSourceCounts.managed} managed · {fleetStatus.nodeSourceCounts.peers} peers
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Issue #98: Search, filters, sort, view toggle */}
      <div className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          {/* Search */}
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--text-muted)]" />
            <input
              type="text"
              placeholder={tr('nodes.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-2 bg-[var(--bg-card)] border border-[var(--border-subtle)] rounded-xl text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          {/* Sort + View toggle */}
          <div className="flex items-center gap-3 flex-wrap">
            <select
              value={`${sortField}-${sortDirection}`}
              onChange={(e) => {
                const [field, dir] = e.target.value.split('-');
                setSortField(field as typeof sortField);
                setSortDirection(dir as typeof sortDirection);
              }}
              aria-label="Sort nodes"
              className="bg-[var(--bg-card)] border border-[var(--border-subtle)] rounded-xl px-3 py-2 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            >
              <option value="blockHeight-desc">Block Height (high–low)</option>
              <option value="blockHeight-asc">Block Height (low–high)</option>
              <option value="peers-desc">Peers (high–low)</option>
              <option value="peers-asc">Peers (low–high)</option>
              <option value="syncPercent-desc">Sync % (high–low)</option>
              <option value="syncPercent-asc">Sync % (low–high)</option>
              <option value="lastSeen-desc">Last Seen (recent)</option>
              <option value="lastSeen-asc">Last Seen (oldest)</option>
            </select>

            <div className="flex items-center bg-[var(--bg-card)] border border-[var(--border-subtle)] rounded-xl p-1">
              <button
                onClick={() => setViewMode('grid')}
                className={`p-2 rounded-xl transition-colors ${viewMode === 'grid' ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'}`}
                aria-label="Grid view"
              >
                <LayoutGrid className="w-4 h-4" />
              </button>
              <button
                onClick={() => setViewMode('list')}
                className={`p-2 rounded-xl transition-colors ${viewMode === 'list' ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'}`}
                aria-label="List view"
              >
                <Table2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Filter pills */}
        <div className="flex flex-wrap items-center gap-2">
          {[
            { id: 'all', label: tr('common.all') },
            { id: 'online', label: tr('nodes.filter.online') },
            { id: 'syncing', label: tr('nodes.filter.syncing') },
            { id: 'offline', label: tr('nodes.filter.offline') },
          ].map((pill) => (
            <button
              key={pill.id}
              onClick={() => setStatusFilter(pill.id as typeof statusFilter)}
              className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                statusFilter === pill.id
                  ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]'
                  : 'bg-[var(--bg-card)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:border-[rgba(255,255,255,0.12)]'
              }`}
            >
              {pill.label}
            </button>
          ))}
          <span className="text-[var(--text-muted)] mx-1">|</span>
          {['GP5', 'Erigon', 'NM', 'Reth'].map((client) => (
            <button
              key={client}
              onClick={() => setClientFilter(clientFilter === client ? 'all' : client)}
              className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
                clientFilter === client
                  ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]'
                  : 'bg-[var(--bg-card)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:border-[rgba(255,255,255,0.12)]'
              }`}
            >
              {client}
            </button>
          ))}
        </div>
      </div>

      {/* Node Cards Grid / List */}
      <div>
        <h3 className="text-base font-medium text-[var(--text-primary)] mb-4">
          Nodes {filterNetwork !== 'all' && `(${filterNetwork})`}
          {searchQuery && <span className="ml-2 text-sm text-[var(--text-muted)]">({filteredNodes.length} results)</span>}
        </h3>
        
        {filteredNodes.length === 0 ? (
          <div className="rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)]">
            <EmptyState
              icon={<Search className={ICON_EMPTY} />}
              title={`No nodes match your search${filterNetwork !== 'all' ? ` on ${filterNetwork}` : ''}`}
              action={{
                label: 'Clear Filters',
                onClick: () => { setSearchQuery(''); setStatusFilter('all'); setClientFilter('all'); setFilterNetwork('all'); },
              }}
            />
          </div>
        ) : viewMode === 'grid' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
            {filteredNodes.map((node) => (
              <div
                key={node.id}
                onClick={() => router.push(`/nodes/${node.id}`)}
                className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] hover:border-[rgba(255,255,255,0.12)] transition-all cursor-pointer"
              >
                {/* Node Header */}
                <div className="flex items-start justify-between mb-3">
                  <div className="flex-1 min-w-0">
                    <h4 className="font-medium text-[var(--text-primary)] truncate">{node.name}</h4>
                    <p className="text-xs text-[var(--text-secondary)]">{node.id.slice(0, 8)}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className="inline-flex items-center justify-center w-7 h-6 rounded-xl text-xs font-mono font-medium border"
                      style={{
                        backgroundColor: getScoreGrade(node) === 'A' ? 'rgba(16,185,129,0.15)' : getScoreGrade(node) === 'B' ? 'rgba(30,144,255,0.15)' : getScoreGrade(node) === 'C' ? 'rgba(245,158,11,0.15)' : 'rgba(239,68,68,0.15)',
                        color: getScoreGrade(node) === 'A' ? 'var(--success)' : getScoreGrade(node) === 'B' ? 'var(--accent-blue)' : getScoreGrade(node) === 'C' ? 'var(--warning)' : 'var(--critical)',
                        borderColor: getScoreGrade(node) === 'A' ? 'rgba(16,185,129,0.3)' : getScoreGrade(node) === 'B' ? 'rgba(30,144,255,0.3)' : getScoreGrade(node) === 'C' ? 'rgba(245,158,11,0.3)' : 'rgba(239,68,68,0.3)',
                      }}
                      title={`Score grade: ${getScoreGrade(node)}`}
                    >
                      {getScoreGrade(node)}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-xl text-xs font-medium border ${getStatusColor(
                        node.status
                      )}`}
                    >
                      {node.status}
                    </span>
                  </div>
                </div>

                {/* Refs #852/#837/#814: node source (agent-managed vs ethstats peer) */}
                <div className="mb-3">
                  <span
                    className="inline-flex items-center px-2 py-0.5 rounded-xl text-xs font-medium border border-[rgba(255,255,255,0.08)] text-[var(--text-secondary)] bg-[rgba(255,255,255,0.03)]"
                    title={nodeSourceInfo(deriveNodeSource(node.hasApiKey)).description}
                  >
                    {nodeSourceInfo(deriveNodeSource(node.hasApiKey)).label}
                  </span>
                </div>

                {/* IPv4 Address */}
                {node.ipv4 && (
                  <div className="mb-2 flex items-center gap-1 text-xs font-mono text-[var(--accent-blue)]">
                    <span title="IP Address">🌐</span>
                    <span>{node.ipv4}</span>
                  </div>
                )}

                {/* Client Badge + State Scheme */}
                <div className="flex items-center gap-2 mb-2 flex-wrap">
                  {(() => {
                    const client = getClientBadge(node.clientType, node.clientVersion);
                    return (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-xs font-medium border"
                        style={{ backgroundColor: client.bg, color: client.color, borderColor: `${client.color}40` }}
                        title={node.clientVersion && node.clientVersion !== 'Unknown' ? node.clientVersion : undefined}
                      >
                        <span>{client.icon}</span>
                        {client.label}
                      </span>
                    );
                  })()}
                  {/* State Scheme Badge */}
                  {node.stateScheme && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-xl text-xs font-mono font-medium ${
                        node.stateScheme === 'path'
                          ? 'bg-[rgba(0,200,150,0.15)] text-[var(--success)] border border-[rgba(0,200,150,0.3)]'
                          : 'bg-[rgba(255,165,0,0.15)] text-[var(--warning)] border border-[rgba(255,165,0,0.3)]'
                      }`}
                      title="State Scheme (PBSS=path, HBSS=hash)"
                    >
                      {node.stateScheme === 'path' ? '🟢 PBSS' : `🟠 ${node.stateScheme}`}
                    </span>
                  )}
                </div>
                {/* Docker Image - show prominently if available */}
                {node.dockerImage && (
                  <div className="mb-1 text-xs font-mono text-[var(--text-secondary)] truncate" title={node.dockerImage}>
                    🐳 {node.dockerImage.split('/').pop()}
                  </div>
                )}
                {/* xdc-node-setup link */}
                {node.ipv4 && (
                  <div className="mb-2 text-xs text-[var(--text-muted)]">
                    <a
                      href={`http://${node.ipv4}:3001`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 hover:text-[var(--accent-blue)] transition-colors"
                      title="Open xdc-node-setup dashboard"
                    >
                      <span>🛠</span>
                      <span>xdc-node-setup</span>
                      <span className="text-[var(--text-secondary)]">↗</span>
                    </a>
                  </div>
                )}

                {/* Block Height + Peak + Last Seen */}
                <div className="mb-3 p-2 rounded-xl bg-[var(--bg-active)]">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs text-[var(--text-secondary)]">Block Height</span>
                    {node.peakBlock && node.peakBlock > 0 && (
                      <span className="text-xs text-[var(--text-secondary)] flex items-center gap-1">
                        Peak: <span className="text-[var(--warning)] font-mono">{node.peakBlock.toLocaleString()}</span>
                        <span className="text-[var(--text-muted)]">·</span>
                        <Clock className="w-2.5 h-2.5" />
                        <span>{formatTimeAgo(node.lastSeen)}</span>
                      </span>
                    )}
                  </div>
                  <div className="text-base font-medium text-[var(--accent-blue)]" style={{ fontFamily: "'JetBrains Mono', monospace" }}>
                    {node.blockHeight.toLocaleString()}
                  </div>
                </div>

                {/* Sync Progress */}
                <div className="mb-3">
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="text-[var(--text-secondary)]">Sync Progress</span>
                    <span className="text-[var(--text-primary)] font-medium">
                      {node.syncPercent.toFixed(2)}%
                    </span>
                  </div>
                  <div className="w-full h-2 bg-[var(--border-input)] rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${
                        node.syncPercent > 99
                          ? 'bg-[var(--success)]'
                          : node.syncPercent >= 90
                          ? 'bg-[var(--warning)]'
                          : 'bg-[var(--critical)]'
                      }`}
                      style={{ width: `${Math.min(node.syncPercent, 100)}%` }}
                    />
                  </div>
                </div>

                {/* Sync Timing */}
                {node.syncStartedAt && (
                  <div className="mb-3 p-2 rounded-xl bg-[rgba(255,255,255,0.03)] border border-[var(--border-subtle)] text-xs space-y-1">
                    <div className="flex items-center gap-1 text-[var(--text-secondary)] mb-1.5">
                      <Clock className="w-3 h-3" />
                      <span className="font-medium text-[var(--text-secondary)]">Sync Timing</span>
                    </div>
                    {/* Sync Started */}
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--text-secondary)]">Started</span>
                      <span className="text-[var(--text-secondary)] font-mono">
                        {formatDateTime(node.syncStartedAt)}{' '}
                        <span className="text-[var(--text-secondary)]">({formatTimeAgo(node.syncStartedAt)})</span>
                      </span>
                    </div>
                    {/* Sync Duration */}
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--text-secondary)]">Duration</span>
                      {node.syncCompletedAt && node.syncDurationSeconds !== undefined ? (
                        <span className="text-[var(--success)] font-mono">{formatDuration(node.syncDurationSeconds)}</span>
                      ) : (
                        <span className="text-[var(--warning)] font-mono flex items-center gap-1">
                          {formatDuration(Math.floor((Date.now() - new Date(node.syncStartedAt).getTime()) / 1000))}
                          <span className="text-[var(--text-secondary)] italic">syncing...</span>
                        </span>
                      )}
                    </div>
                    {/* Sync Progress blocks */}
                    {(node.syncStartBlock !== undefined || node.syncTargetBlock !== undefined) && (
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">Blocks</span>
                        <span className="text-[var(--text-secondary)] font-mono text-xs">
                          {node.syncStartBlock !== undefined ? node.syncStartBlock.toLocaleString() : '?'}
                          {' → '}
                          <span className="text-[var(--accent-blue)]">{node.blockHeight.toLocaleString()}</span>
                          {node.syncTargetBlock !== undefined && (
                            <span className="text-[var(--text-secondary)]"> / {node.syncTargetBlock.toLocaleString()}</span>
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Compact Resource + OS Row */}
                {/* Refs #852/#837/#814: these are agent-only host metrics —
                    a peer with no SkyNet agent renders '—' with a "not
                    applicable" tooltip rather than a misleading 0%. */}
                {(() => {
                  const source = deriveNodeSource(node.hasApiKey);
                  const cpu = presentAgentOnlyMetric(source, node.cpuPercent, (v) => `${v.toFixed(0)}%`);
                  const mem = presentAgentOnlyMetric(source, node.memoryPercent, (v) => `${v.toFixed(0)}%`);
                  const disk = presentAgentOnlyMetric(source, node.diskPercent, (v) => `${v.toFixed(0)}%`);
                  return (
                    <div className="mb-3 flex items-center gap-1.5 flex-wrap">
                      <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-xl bg-[var(--bg-hover)] text-xs" title={cpu.tooltip || undefined}>
                        <Cpu className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                        <span style={{ color: cpu.availability === 'value' ? getResourceColor(node.cpuPercent as number) : 'var(--text-muted)' }}>{cpu.display}</span>
                      </span>
                      <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-xl bg-[var(--bg-hover)] text-xs" title={mem.tooltip || undefined}>
                        <MemoryStick className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                        <span style={{ color: mem.availability === 'value' ? getResourceColor(node.memoryPercent as number) : 'var(--text-muted)' }}>{mem.display}</span>
                      </span>
                      <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-xl bg-[var(--bg-hover)] text-xs" title={disk.tooltip || undefined}>
                        <HardDrive className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                        <span style={{ color: disk.availability === 'value' ? getResourceColor(node.diskPercent as number) : 'var(--text-muted)' }}>{disk.display}</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded-xl bg-[var(--bg-hover)] text-xs text-[var(--text-secondary)]" title={node.osType || 'Linux'}>
                        {getOSIcon(node.osType)} {node.osType ? node.osType.split(' ')[0] : 'Linux'}
                      </span>
                    </div>
                  );
                })()}

                {/* Block Diff */}
                {node.blockDiff !== undefined && node.blockDiff > 0 && (
                  <div className="mb-3 flex items-center gap-1.5 text-xs text-[var(--success)]">
                    <TrendingUp className="w-3 h-3" />
                    <span>↑{node.blockDiff.toLocaleString()} blocks since last update</span>
                  </div>
                )}

                {/* Peers */}
                <div className="flex items-center justify-between text-xs text-[var(--text-secondary)] mb-2">
                  <span>Peers</span>
                  <span className="text-[var(--text-primary)] font-medium" style={{ fontFamily: "'JetBrains Mono', monospace" }}>{node.peerCount}</span>
                </div>

                {/* Health Score */}
                {(() => {
                  const score = node.healthScore ?? 0;
                  const hColor = score >= 80 ? 'var(--success)' : score >= 50 ? 'var(--warning)' : 'var(--critical)';
                  return (
                    <div className="flex items-center justify-between text-xs text-[var(--text-secondary)] mb-2">
                      <span>Health</span>
                      <div className="flex items-center gap-1.5">
                        <div className="w-16 h-1.5 bg-[var(--border-input)] rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{ width: `${score}%`, backgroundColor: hColor }}
                          />
                        </div>
                        <span className="font-medium" style={{ color: hColor }}>{score}</span>
                      </div>
                    </div>
                  );
                })()}

                {/* Footer */}
                <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between text-xs text-[var(--text-secondary)]">
                  {!node.peakBlock || node.peakBlock === 0 ? (
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {formatTimeAgo(node.lastSeen)}
                    </span>
                  ) : (
                    <span className="flex items-center gap-1">
                      <Wifi className="w-3 h-3" />
                      <span style={{ fontFamily: "'JetBrains Mono', monospace" }}>{node.peerCount}</span> peers
                    </span>
                  )}
                  <span className="capitalize">{node.network}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] overflow-hidden">
            <table className="w-full min-w-[700px]">
              <thead>
                <tr className="border-b border-[var(--border-subtle)]">
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Node</th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Status</th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Client</th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => { setSortField('blockHeight'); setSortDirection(sortField === 'blockHeight' && sortDirection === 'desc' ? 'asc' : 'desc'); }}>
                    <span className="flex items-center gap-1">Block <ArrowUpDown className="w-3 h-3" /></span>
                  </th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => { setSortField('peers'); setSortDirection(sortField === 'peers' && sortDirection === 'desc' ? 'asc' : 'desc'); }}>
                    <span className="flex items-center gap-1">Peers <ArrowUpDown className="w-3 h-3" /></span>
                  </th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => { setSortField('syncPercent'); setSortDirection(sortField === 'syncPercent' && sortDirection === 'desc' ? 'asc' : 'desc'); }}>
                    <span className="flex items-center gap-1">Sync <ArrowUpDown className="w-3 h-3" /></span>
                  </th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => { setSortField('lastSeen'); setSortDirection(sortField === 'lastSeen' && sortDirection === 'desc' ? 'asc' : 'desc'); }}>
                    <span className="flex items-center gap-1">Last Seen <ArrowUpDown className="w-3 h-3" /></span>
                  </th>
                  <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Grade</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {filteredNodes.map((node) => {
                  const client = getClientBadge(node.clientType, node.clientVersion);
                  const grade = getScoreGrade(node);
                  return (
                    <tr
                      key={node.id}
                      onClick={() => router.push(`/nodes/${node.id}`)}
                      className="hover:bg-[rgba(255,255,255,0.03)] cursor-pointer"
                    >
                      <td className="py-3 px-4">
                        <div className="font-medium text-[var(--text-primary)]">{node.name}</div>
                        <div className="text-xs text-[var(--text-secondary)] flex items-center gap-1.5">
                          <span>{node.ipv4 || node.id.slice(0, 8)}</span>
                          {/* Refs #852/#837/#814: node source badge */}
                          <span
                            className="px-1.5 py-0 rounded-xl border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)]"
                            title={nodeSourceInfo(deriveNodeSource(node.hasApiKey)).description}
                          >
                            {nodeSourceInfo(deriveNodeSource(node.hasApiKey)).label}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-xl text-xs font-medium border ${getStatusColor(node.status)}`}>
                          {node.status}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-xl text-xs font-medium border" style={{ backgroundColor: client.bg, color: client.color, borderColor: `${client.color}40` }}>
                          <span>{client.icon}</span>
                          {client.label}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-[var(--accent-blue)]" style={{ fontFamily: "'JetBrains Mono', monospace" }}>{node.blockHeight.toLocaleString()}</td>
                      <td className="py-3 px-4 text-[var(--text-primary)]" style={{ fontFamily: "'JetBrains Mono', monospace" }}>{node.peerCount}</td>
                      <td className="py-3 px-4">
                        <span className={node.syncPercent >= 99 ? 'text-[var(--success)]' : 'text-[var(--warning)]'}>
                          {node.syncPercent.toFixed(1)}%
                        </span>
                      </td>
                      <td className="py-3 px-4 text-xs text-[var(--text-secondary)]">{formatTimeAgo(node.lastSeen)}</td>
                      <td className="py-3 px-4">
                        <span
                          className="inline-flex items-center justify-center w-7 h-6 rounded-xl text-xs font-mono font-medium border"
                          style={{
                            backgroundColor: grade === 'A' ? 'rgba(16,185,129,0.15)' : grade === 'B' ? 'rgba(30,144,255,0.15)' : grade === 'C' ? 'rgba(245,158,11,0.15)' : 'rgba(239,68,68,0.15)',
                            color: grade === 'A' ? 'var(--success)' : grade === 'B' ? 'var(--accent-blue)' : grade === 'C' ? 'var(--warning)' : 'var(--critical)',
                            borderColor: grade === 'A' ? 'rgba(16,185,129,0.3)' : grade === 'B' ? 'rgba(30,144,255,0.3)' : grade === 'C' ? 'rgba(245,158,11,0.3)' : 'rgba(239,68,68,0.3)',
                          }}
                        >
                          {grade}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
    </DashboardLayout>
  );
}
