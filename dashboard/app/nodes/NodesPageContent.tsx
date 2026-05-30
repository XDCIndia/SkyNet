'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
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
} from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import ClientDistributionChart from '@/components/ClientDistributionChart';
import NetworkFilter from '@/components/NetworkFilter';
import type { SkyNetNode, FleetStatus } from '@/lib/types';

/**
 * SkyNet Nodes Page Content Component
 * Displays fleet overview with stats, client distribution, network filter, and node cards
 * Auto-refreshes every 30 seconds
 */
export default function NodesPageContent() {
  const router = useRouter();
  const [nodes, setNodes] = useState<SkyNetNode[]>([]);
  const searchParams = useSearchParams();
  const [fleetStatus, setFleetStatus] = useState<FleetStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterNetwork, setFilterNetwork] = useState(() => searchParams.get('network') || 'all');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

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
        cpuPercent: node.cpuPercent ?? 0,
        memoryPercent: node.memoryPercent ?? 0,
        diskPercent: node.diskPercent ?? 0,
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

  // Filter nodes by network
  const filteredNodes = useMemo(() => {
    if (filterNetwork === 'all') {
      return nodes;
    }
    return nodes.filter(node => node.network === filterNetwork);
  }, [nodes, filterNetwork]);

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

  // Helper: Determine client display name
  const getClientDisplayName = (clientType: string, clientVersion: string): string => {
    const ct = clientType.toLowerCase();
    const version = clientVersion.toLowerCase();
    
    // Check if geth with XDC Client version (v2.6.x or XDC/v2.x)
    if (ct === 'geth' && (version.includes('v2.6.') || version.includes('xdc/v2.'))) {
      return 'XDC';
    }
    
    // Otherwise return normal client type
    return clientType?.charAt(0).toUpperCase() + clientType.slice(1);
  };

  // Get client badge color
  const getClientColor = (clientType: string) => {
    const client = clientType.toLowerCase();
    switch (client) {
      case 'geth': case 'xdc':
        return 'bg-[rgba(30,144,255,0.15)] text-[var(--accent-blue)]';
      case 'geth-pr5': case 'gp5':
        return 'bg-[rgba(14,165,233,0.15)] text-[#0EA5E9]';
      case 'nethermind':
        return 'bg-[rgba(139,92,246,0.15)] text-[var(--purple)]';
      case 'erigon':
        return 'bg-[rgba(245,158,11,0.15)] text-[var(--warning)]';
      case 'reth':
        return 'bg-[rgba(16,185,129,0.15)] text-[var(--success)]';
      default:
        return 'bg-[rgba(107,114,128,0.15)] text-[var(--text-secondary)]';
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
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="flex flex-col items-center gap-3">
          <RefreshCw className="w-8 h-8 text-[var(--accent-blue)] animate-spin" />
          <p className="text-sm text-[var(--text-secondary)]">Loading fleet status...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="flex flex-col items-center gap-3 max-w-md text-center">
          <div className="w-16 h-16 rounded-xl bg-[rgba(239,68,68,0.15)] flex items-center justify-center">
            <AlertTriangle className="w-8 h-8 text-[var(--critical)]" />
          </div>
          <h3 className="text-lg font-semibold text-[var(--text-primary)]">Failed to Load Fleet Status</h3>
          <p className="text-sm text-[var(--text-secondary)]">{error}</p>
          <button
            onClick={() => {
              setLoading(true);
              fetchFleetStatus();
            }}
            className="flex items-center gap-2 px-4 py-2 rounded-lg bg-[var(--accent-blue)] text-white hover:bg-[var(--accent-blue)]/90 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <DashboardLayout>
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-[var(--text-primary)]">SkyNet Nodes</h1>
          <p className="text-sm text-[var(--text-secondary)] mt-1">
            Monitor and manage XDC fleet nodes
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
            className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[var(--accent-blue)] text-white hover:bg-[var(--accent-blue)]/90 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Refresh
          </button>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
          <div className="flex items-center gap-3 mb-2">
            <Server className="w-5 h-5 text-[var(--accent-blue)]" />
            <span className="text-sm text-[var(--text-secondary)]">Total Nodes</span>
          </div>
          <div className="text-2xl font-bold text-[var(--text-primary)]">{stats.total}</div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
          <div className="flex items-center gap-3 mb-2">
            <CheckCircle2 className="w-5 h-5 text-[var(--success)]" />
            <span className="text-sm text-[var(--text-secondary)]">Healthy</span>
          </div>
          <div className="text-2xl font-bold text-[var(--success)]">{stats.healthy}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            {stats.total > 0 ? ((stats.healthy / stats.total) * 100).toFixed(1) : 0}% of fleet
          </div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
          <div className="flex items-center gap-3 mb-2">
            <Activity className="w-5 h-5 text-[var(--warning)]" />
            <span className="text-sm text-[var(--text-secondary)]">Syncing</span>
          </div>
          <div className="text-2xl font-bold text-[var(--warning)]">{stats.syncing}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            Avg: {stats.avgSyncPercent.toFixed(1)}% synced
          </div>
        </div>

        <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
          <div className="flex items-center gap-3 mb-2">
            <AlertTriangle className="w-5 h-5 text-[var(--critical)]" />
            <span className="text-sm text-[var(--text-secondary)]">Offline</span>
          </div>
          <div className="text-2xl font-bold text-[var(--critical)]">{stats.offline}</div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            {stats.total > 0 ? ((stats.offline / stats.total) * 100).toFixed(1) : 0}% of fleet
          </div>
        </div>
      </div>

      {/* Client Distribution Chart */}
      {fleetStatus && fleetStatus.clientDistribution.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
            <h3 className="text-lg font-semibold text-[var(--text-primary)] mb-4">Client Distribution</h3>
            <ClientDistributionChart
              data={fleetStatus.clientDistribution}
              total={stats.total}
            />
          </div>

          {/* Fleet Max Block */}
          <div className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
            <h3 className="text-lg font-semibold text-[var(--text-primary)] mb-4">Fleet Status</h3>
            <div className="space-y-4">
              <div className="flex items-center justify-between p-3 rounded-lg bg-[rgba(30,144,255,0.1)]">
                <div className="flex items-center gap-2">
                  <Zap className="w-5 h-5 text-[var(--accent-blue)]" />
                  <span className="text-sm text-[var(--text-primary)]">Max Block Height</span>
                </div>
                <span className="text-lg font-bold font-mono text-[var(--accent-blue)]">
                  {fleetStatus.fleetMaxBlock.toLocaleString()}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="p-3 rounded-lg bg-[rgba(16,185,129,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Healthy Nodes</div>
                  <div className="text-xl font-bold text-[var(--success)]">
                    {fleetStatus.healthyNodes}
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-[rgba(245,158,11,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Syncing Nodes</div>
                  <div className="text-xl font-bold text-[var(--warning)]">
                    {fleetStatus.syncingNodes}
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-[rgba(239,68,68,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Offline Nodes</div>
                  <div className="text-xl font-bold text-[var(--critical)]">
                    {fleetStatus.offlineNodes}
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-[rgba(107,114,128,0.1)]">
                  <div className="text-xs text-[var(--text-secondary)] mb-1">Total Nodes</div>
                  <div className="text-xl font-bold text-[var(--text-primary)]">
                    {fleetStatus.totalNodes}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Node Cards Grid */}
      <div>
        <h3 className="text-lg font-semibold text-[var(--text-primary)] mb-4">
          Nodes {filterNetwork !== 'all' && `(${filterNetwork})`}
        </h3>
        
        {filteredNodes.length === 0 ? (
          <div className="flex items-center justify-center py-12 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)]">
            <p className="text-sm text-[var(--text-secondary)]">
              No nodes found {filterNetwork !== 'all' && `on ${filterNetwork}`}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
            {filteredNodes.map((node) => (
              <div
                key={node.id}
                onClick={() => router.push(`/nodes/${node.id}`)}
                className="p-4 rounded-xl border bg-[var(--bg-card)] border-[rgba(255,255,255,0.06)] hover:border-[rgba(255,255,255,0.12)] transition-all cursor-pointer"
              >
                {/* Node Header */}
                <div className="flex items-start justify-between mb-3">
                  <div className="flex-1 min-w-0">
                    <h4 className="font-medium text-[var(--text-primary)] truncate">{node.name}</h4>
                    <p className="text-xs text-[var(--text-secondary)]">{node.id.slice(0, 8)}</p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium border ${getStatusColor(
                      node.status
                    )}`}
                  >
                    {node.status}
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
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium ${getClientColor(
                      node.clientType
                    )}`}
                    title={node.clientVersion && node.clientVersion !== 'Unknown' ? node.clientVersion : undefined}
                  >
                    {getClientDisplayName(node.clientType, node.clientVersion)}
                  </span>
                  {/* State Scheme Badge */}
                  {node.stateScheme && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-medium ${
                        node.stateScheme === 'path'
                          ? 'bg-[rgba(0,200,150,0.15)] text-[#00C896] border border-[rgba(0,200,150,0.3)]'
                          : 'bg-[rgba(255,165,0,0.15)] text-[#FFA500] border border-[rgba(255,165,0,0.3)]'
                      }`}
                      title="State Scheme (PBSS=path, HBSS=hash)"
                    >
                      {node.stateScheme === 'path' ? '🟢 PBSS' : `🟠 ${node.stateScheme}`}
                    </span>
                  )}
                </div>
                {/* Docker Image - show prominently if available */}
                {node.dockerImage && (
                  <div className="mb-1 text-[10px] font-mono text-[var(--text-secondary)] truncate" title={node.dockerImage}>
                    🐳 {node.dockerImage.split('/').pop()}
                  </div>
                )}
                {/* xdc-node-setup link */}
                {node.ipv4 && (
                  <div className="mb-2 text-[10px] text-[var(--text-muted)]">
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
                <div className="mb-3 p-2 rounded-lg bg-[rgba(30,144,255,0.1)]">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs text-[var(--text-secondary)]">Block Height</span>
                    {node.peakBlock && node.peakBlock > 0 && (
                      <span className="text-[10px] text-[var(--text-secondary)] flex items-center gap-1">
                        Peak: <span className="text-[var(--warning)] font-mono">{node.peakBlock.toLocaleString()}</span>
                        <span className="text-[var(--text-muted)]">·</span>
                        <Clock className="w-2.5 h-2.5" />
                        <span>{formatTimeAgo(node.lastSeen)}</span>
                      </span>
                    )}
                  </div>
                  <div className="text-lg font-bold font-mono text-[var(--accent-blue)]">
                    {node.blockHeight.toLocaleString()}
                  </div>
                </div>

                {/* Sync Progress */}
                <div className="mb-3">
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="text-[var(--text-secondary)]">Sync Progress</span>
                    <span className="text-[var(--text-primary)] font-semibold">
                      {node.syncPercent.toFixed(2)}%
                    </span>
                  </div>
                  <div className="w-full h-2 bg-[rgba(255,255,255,0.1)] rounded-full overflow-hidden">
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
                  <div className="mb-3 p-2 rounded-lg bg-[rgba(255,255,255,0.03)] border border-[rgba(255,255,255,0.06)] text-xs space-y-1">
                    <div className="flex items-center gap-1 text-[var(--text-secondary)] mb-1.5">
                      <Clock className="w-3 h-3" />
                      <span className="font-medium text-[var(--text-secondary)]">Sync Timing</span>
                    </div>
                    {/* Sync Started */}
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--text-secondary)]">Started</span>
                      <span className="text-[var(--text-gray-300)] font-mono">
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
                        <span className="text-[var(--text-gray-300)] font-mono text-[10px]">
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
                <div className="mb-3 flex items-center gap-1.5 flex-wrap">
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[rgba(255,255,255,0.05)] text-[10px]">
                    <Cpu className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                    <span style={{ color: getResourceColor(node.cpuPercent) }}>{node.cpuPercent.toFixed(0)}%</span>
                  </span>
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[rgba(255,255,255,0.05)] text-[10px]">
                    <MemoryStick className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                    <span style={{ color: getResourceColor(node.memoryPercent) }}>{node.memoryPercent.toFixed(0)}%</span>
                  </span>
                  <span className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-[rgba(255,255,255,0.05)] text-[10px]">
                    <HardDrive className="w-2.5 h-2.5 text-[var(--text-secondary)]" />
                    <span style={{ color: getResourceColor(node.diskPercent) }}>{node.diskPercent.toFixed(0)}%</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-[rgba(255,255,255,0.05)] text-[10px] text-[var(--text-secondary)]" title={node.osType || 'Linux'}>
                    {getOSIcon(node.osType)} {node.osType ? node.osType.split(' ')[0] : 'Linux'}
                  </span>
                </div>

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
                  <span className="text-[var(--text-primary)] font-medium">{node.peerCount}</span>
                </div>

                {/* Health Score */}
                {(() => {
                  const score = node.healthScore ?? 0;
                  const hColor = score >= 80 ? 'var(--success)' : score >= 50 ? 'var(--warning)' : 'var(--critical)';
                  return (
                    <div className="flex items-center justify-between text-xs text-[var(--text-secondary)] mb-2">
                      <span>Health</span>
                      <div className="flex items-center gap-1.5">
                        <div className="w-16 h-1.5 bg-[rgba(255,255,255,0.1)] rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{ width: `${score}%`, backgroundColor: hColor }}
                          />
                        </div>
                        <span className="font-semibold" style={{ color: hColor }}>{score}</span>
                      </div>
                    </div>
                  );
                })()}

                {/* Footer */}
                <div className="pt-3 border-t border-[rgba(255,255,255,0.06)] flex items-center justify-between text-xs text-[var(--text-secondary)]">
                  {!node.peakBlock || node.peakBlock === 0 ? (
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {formatTimeAgo(node.lastSeen)}
                    </span>
                  ) : (
                    <span className="flex items-center gap-1">
                      <Wifi className="w-3 h-3" />
                      {node.peerCount} peers
                    </span>
                  )}
                  <span className="capitalize">{node.network}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
    </DashboardLayout>
  );
}
