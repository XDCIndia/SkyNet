'use client';

import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useI18n } from '@/components/I18nProvider';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { SkeletonTableRows } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { useWebSocket } from '@/lib/hooks/useWebSocket';
import { formatTimeAgo } from '@/lib/formatters';
import { 
  Server, 
  AlertTriangle, 
  CheckCircle2, 
  ChevronDown, 
  ChevronRight,
  RefreshCw,
  Clock,
  MapPin,
  Cpu,
  HardDrive,
  MemoryStick,
  Activity,
  X,
  Wifi,
  Layers,
  Trash2,
  AlertCircle,
  Eye,
  EyeOff,
  ChevronUp,
  Filter,
  Square,
  CheckSquare,
  Play,
  CircleDot,
} from 'lucide-react';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import ClientCveAlert from '@/components/ClientCveAlert';
import ClientDistributionChart from '@/components/ClientDistributionChart';
import NodeTierCard from '@/components/fleet/NodeTierCard';
import HardwareDistributionPanel from '@/components/fleet/HardwareDistributionPanel';
import ArchivedNodesPanel from '@/components/fleet/ArchivedNodesPanel';
import TopologyMap, { type TopologyNode } from './components/TopologyMap';
import NodeComparison from './components/NodeComparison';

type NodeStatus = 'online' | 'degraded' | 'offline';
type NodeRole = 'masternode' | 'fullnode' | 'archive' | 'rpc';

interface FleetNode {
  id: string;
  name: string;
  host: string;
  role: NodeRole;
  location_city: string;
  location_country: string;
  is_active: boolean;
  block_height: number;
  sync_percent: number;
  peer_count: number;
  cpu_percent: number;
  memory_percent: number;
  disk_percent: number;
  rpc_latency_ms: number;
  is_syncing: boolean;
  client_version: string;
  last_seen: string;
  status: NodeStatus;
  client_type?: string;
  sentries?: { port: number; protocol: string; peers: number }[];
}

interface Incident {
  id: number;
  node_id: string;
  node_name: string;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  description: string;
  status: string;
  detected_at: string;
  resolved_at: string | null;
}

function StatusDot({ status }: { status: NodeStatus }) {
  const colors = {
    online: 'bg-[var(--success)]',
    degraded: 'bg-[var(--warning)]',
    offline: 'bg-[var(--critical)]',
  };
  
  return (
    <span className={`inline-flex w-2.5 h-2.5 rounded-full ${colors[status]} ${status !== 'online' ? 'animate-pulse' : ''}`} />
  );
}

function SeverityBadge({ severity }: { severity: 'critical' | 'warning' | 'info' }) {
  const styles = {
    critical: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
    warning: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
    info: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
  };
  
  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl border ${styles[severity]}`}>
      {severity?.toUpperCase()}
    </span>
  );
}

function getNodeStatus(lastSeen: string | null): NodeStatus {
  if (!lastSeen) return 'offline';
  
  const diff = Date.now() - new Date(lastSeen).getTime();
  const minutes = Math.floor(diff / 60000);
  
  if (minutes < 2) return 'online';
  if (minutes < 5) return 'degraded';
  return 'offline';
}

function getNodeTier(node: FleetNode): 'synced' | 'syncing' | 'offline' {
  if (node.status === 'offline' || !node.is_active) return 'offline';
  if (node.status === 'online' && node.sync_percent >= 99) return 'synced';
  return 'syncing';
}

function getScoreGrade(node: FleetNode): string {
  if (node.status === 'offline' || !node.is_active) return 'F';
  if (node.sync_percent >= 99 && node.peer_count >= 5) return 'A';
  if (node.sync_percent >= 95 && node.peer_count >= 3) return 'B';
  if (node.sync_percent >= 90) return 'C';
  if (node.sync_percent >= 50) return 'D';
  return 'F';
}

function Toast({ message, onClose }: { message: string; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 3000);
    return () => clearTimeout(timer);
  }, [onClose]);

  return (
    <div className="fixed bottom-24 right-6 bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl px-4 py-3 shadow-lg z-50 flex items-center gap-3 animate-fade-in">
      <CheckCircle2 className="w-5 h-5 text-[var(--success)]" />
      <span className="text-sm">{message}</span>
      <button onClick={onClose} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

// Bulk Delete Confirmation Dialog with Type-to-Confirm
function BulkDeleteConfirmDialog({
  isOpen,
  nodeCount,
  onConfirm,
  onCancel,
  isLoading = false,
  triggerButtonRef
}: {
  isOpen: boolean;
  nodeCount: number;
  onConfirm: () => void;
  onCancel: () => void;
  isLoading?: boolean;
  triggerButtonRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const [confirmText, setConfirmText] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);

  const expectedConfirmText = 'DELETE';
  const isConfirmed = confirmText.toUpperCase() === expectedConfirmText;

  // Focus trap: cycle through focusable elements
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onCancel();
      return;
    }

    // Focus trap within dialog
    if (e.key === 'Tab' && dialogRef.current) {
      const focusableElements = dialogRef.current.querySelectorAll(
        'input, button, [tabindex]:not([tabindex="-1"])'
      );
      const firstElement = focusableElements[0] as HTMLElement;
      const lastElement = focusableElements[focusableElements.length - 1] as HTMLElement;

      if (e.shiftKey) {
        if (document.activeElement === firstElement) {
          e.preventDefault();
          lastElement?.focus();
        }
      } else {
        if (document.activeElement === lastElement) {
          e.preventDefault();
          firstElement?.focus();
        }
      }
    }
  };

  // Focus input on mount
  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
    }
  }, [isOpen]);

  // Return focus to trigger button on close
  const handleClose = () => {
    onCancel();
    triggerButtonRef?.current?.focus();
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50"
      onClick={(e) => { if (e.target === e.currentTarget) handleClose(); }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bulk-delete-title"
        aria-describedby="bulk-delete-description"
        className="bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl p-6 max-w-md w-full mx-4 shadow-2xl"
      >
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-xl bg-[var(--critical)]/10 flex items-center justify-center">
            <AlertCircle className={`${ICON_CARD} text-[var(--critical)]`} aria-hidden="true" />
          </div>
          <h2 id="bulk-delete-title" className="text-base font-medium text-[var(--text-primary)]">
            Delete {nodeCount} Nodes
          </h2>
        </div>

        <div id="bulk-delete-description" className="space-y-4 mb-6">
          <p className="text-[var(--text-secondary)] leading-relaxed">
            Selected nodes will be soft-deleted (marked <code className="text-[var(--text-primary)] bg-[var(--bg-hover)] px-1.5 py-0.5 rounded-xl text-xs font-mono">is_active=false</code>). Historical metrics are retained for 90 days per retention policy.
          </p>

          <div>
            <label htmlFor="bulk-delete-confirm-input" className="block text-sm font-medium text-[var(--text-primary)] mb-2">
              Type <span className="font-mono bg-[var(--bg-hover)] px-1.5 py-0.5 rounded-xl text-xs">DELETE</span> to confirm:
            </label>
            <input
              ref={inputRef}
              id="bulk-delete-confirm-input"
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="Enter DELETE to confirm"
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl text-sm focus:outline-none focus:border-[var(--accent-blue)] transition-colors"
              disabled={isLoading}
            />
          </div>
        </div>

        <div className="flex justify-between gap-3">
          <button
            ref={cancelButtonRef}
            onClick={handleClose}
            disabled={isLoading}
            className="flex-1 px-4 py-2 bg-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/90 rounded-xl text-sm font-medium text-[var(--text-primary)] transition-colors disabled:opacity-50"
            aria-label="Cancel delete operation"
          >
            Cancel
          </button>
          <button
            ref={deleteButtonRef}
            onClick={onConfirm}
            disabled={!isConfirmed || isLoading}
            className={`flex-1 px-4 py-2 rounded-xl text-sm font-medium transition-colors flex items-center justify-center gap-2 ${
              isConfirmed && !isLoading
                ? 'bg-[var(--critical)] hover:bg-[var(--critical)]/90 text-[var(--text-primary)] cursor-pointer'
                : 'bg-[var(--critical)]/50 text-[var(--text-tertiary)] cursor-not-allowed'
            }`}
            aria-label={`Delete ${nodeCount} nodes - button ${isConfirmed ? 'enabled' : 'disabled'}`}
          >
            {isLoading && <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />}
            Delete {nodeCount} Nodes
          </button>
        </div>
      </div>
    </div>
  );
}

export default function FleetPage() {
  const { t: tr } = useI18n();
  const router = useRouter();
  const bulkDeleteButtonRef = useRef<HTMLButtonElement>(null);
  const [nodes, setNodes] = useState<FleetNode[]>([]);
  const [stats, setStats] = useState({
    totalNodes: 0,
    healthyNodes: 0,
    degradedNodes: 0,
    offlineNodes: 0,
    healthScore: 0,
    maxBlockHeight: 0,
  });
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);
  const [sortField, setSortField] = useState<string>('name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [roleFilter, setRoleFilter] = useState<NodeRole | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<NodeStatus | 'all'>('all');
  const [toast, setToast] = useState<string | null>(null);

  // New state for requested features
  const [selectedNodes, setSelectedNodes] = useState<Set<string>>(new Set());
  const [showZeroBlockNodes, setShowZeroBlockNodes] = useState(true);
  const [incidentsCollapsed, setIncidentsCollapsed] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);
  const [topologyNodes, setTopologyNodes] = useState<TopologyNode[]>([]);
  const [topologyLoading, setTopologyLoading] = useState(true);
  const [isRollingRestart, setIsRollingRestart] = useState(false);

  // WebSocket for live updates
  const { incidents: wsIncidents, connected: wsConnected } = useWebSocket();

  const fetchFleet = useCallback(async () => {
    try {
      const [fleetRes, incidentsRes] = await Promise.all([
        fetch('/api/v1/fleet/status', { cache: 'no-store' }),
        fetch('/api/v1/incidents?status=active', { cache: 'no-store' }),
      ]);

      if (fleetRes.ok) {
        const fleetJson = await fleetRes.json();
        const fleetData = fleetJson.data || fleetJson;
        const fleetNodes: any[] = fleetData.nodes || [];
        
        const mappedNodes: FleetNode[] = fleetNodes.map((n: any) => ({
          id: n.id,
          name: n.name,
          host: n.host,
          role: n.role,
          location_city: n.location_city || 'Unknown',
          location_country: n.location_country || 'XX',
          is_active: n.isActive ?? n.is_active ?? true,
          block_height: n.blockHeight || n.block_height || 0,
          sync_percent: n.syncPercent || n.sync_percent || 0,
          peer_count: n.peerCount || n.peer_count || 0,
          cpu_percent: n.cpuPercent || n.cpu_percent || 0,
          memory_percent: n.memoryPercent || n.memory_percent || 0,
          disk_percent: n.diskPercent || n.disk_percent || 0,
          rpc_latency_ms: n.rpcLatencyMs || n.rpc_latency_ms || 0,
          is_syncing: n.isSyncing || n.is_syncing || false,
          client_version: n.clientVersion || n.client_version || 'Unknown',
          client_type: n.clientType || n.client_type || 'unknown',
          sentries: n.sentries || [],
          last_seen: n.lastSeen || n.last_seen,
          status: getNodeStatus(n.lastSeen || n.last_seen),
        }));
        
        setNodes(mappedNodes);
        setStats({
          totalNodes: fleetData.totalNodes || mappedNodes.length,
          healthyNodes: fleetData.healthyNodes || mappedNodes.filter(n => n.status === 'online').length,
          degradedNodes: mappedNodes.filter(n => n.status === 'degraded').length,
          offlineNodes: fleetData.offlineNodes || mappedNodes.filter(n => n.status === 'offline').length,
          healthScore: fleetData.healthScore || 0,
          maxBlockHeight: Math.max(...mappedNodes.map(n => n.block_height), 0),
        });
      }

      if (incidentsRes.ok) {
        const incidentsData = await incidentsRes.json();
        setIncidents(incidentsData.incidents || []);
      }
    } catch (err) {
      console.error('Failed to fetch fleet:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Fetch topology peer matrix for the mini-map (Issue #100)
  const fetchTopology = useCallback(async () => {
    try {
      setTopologyLoading(true);
      const res = await fetch('/api/v1/fleet/peers', { cache: 'no-store' });
      if (!res.ok) {
        setTopologyNodes([]);
        return;
      }
      const data = await res.json();
      const matrix: Record<string, string[]> = data.matrix || {};
      const nodeMap: Record<string, any> = {};
      (data.nodes || []).forEach((n: any) => { nodeMap[n.id] = n; });

      const topo: TopologyNode[] = nodes.map((n) => ({
        id: n.id,
        name: n.name,
        clientType: n.client_type || 'unknown',
        status: n.status === 'online' && n.sync_percent >= 99 ? 'online' : n.status === 'offline' ? 'offline' : 'syncing',
        peerCount: n.peer_count,
        blockHeight: n.block_height,
        syncPercent: n.sync_percent,
        connectedTo: matrix[n.id] || [],
        location: `${n.location_city}, ${n.location_country}`,
      }));
      setTopologyNodes(topo);
    } catch (err) {
      console.error('Failed to fetch topology:', err);
      setTopologyNodes([]);
    } finally {
      setTopologyLoading(false);
    }
  }, [nodes]);

  useEffect(() => {
    fetchFleet();
    const interval = setInterval(fetchFleet, 10000);
    return () => clearInterval(interval);
  }, [fetchFleet]);

  useEffect(() => {
    if (nodes.length > 0) fetchTopology();
  }, [nodes, fetchTopology]);

  useEffect(() => {
    if (wsIncidents) {
      setIncidents((wsIncidents as any).data || []);
    }
  }, [wsIncidents]);

  // Rolling restart: queue restart commands for all active nodes sequentially (Issue #100)
  const handleRollingRestart = async () => {
    if (!window.confirm('Queue rolling restart for all active fleet nodes?')) return;
    setIsRollingRestart(true);
    try {
      const targets = nodes.filter(n => n.status !== 'offline');
      let queued = 0;
      for (const n of targets) {
        try {
          const res = await fetchWithAdminAuth(`/api/v1/nodes/${n.id}/commands`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command: 'restart', params: {} }),
          });
          if (res.ok) queued++;
        } catch {
          // continue with next node
        }
      }
      setToast(`Rolling restart queued for ${queued} nodes`);
    } catch (err) {
      setToast('Rolling restart failed');
    } finally {
      setIsRollingRestart(false);
    }
  };

  // Toggle node selection
  const toggleNodeSelection = (nodeId: string) => {
    const newSelected = new Set(selectedNodes);
    if (newSelected.has(nodeId)) {
      newSelected.delete(nodeId);
    } else {
      newSelected.add(nodeId);
    }
    setSelectedNodes(newSelected);
  };

  // Select/deselect all visible nodes
  const toggleSelectAll = () => {
    if (selectedNodes.size === filteredAndSortedNodes.length) {
      setSelectedNodes(new Set());
    } else {
      setSelectedNodes(new Set(filteredAndSortedNodes.map(n => n.id)));
    }
  };

  // Bulk delete nodes via the bulk endpoint (single transaction per batch)
  // instead of N per-node DELETEs (#462). The API caps batches at 100 IDs.
  const postBulkDelete = async (nodeIds: string[]): Promise<{ deleted: number; failed: number; ok: boolean; error?: string }> => {
    let deleted = 0;
    let failed = 0;
    for (let i = 0; i < nodeIds.length; i += 100) {
      const batch = nodeIds.slice(i, i + 100);
      try {
        // v1 bulk-delete requires auth: send the operator admin token (#377).
        // Never hardcode API keys in client code — they ship in the browser bundle.
        const res = await fetchWithAdminAuth('/api/v1/nodes/bulk-delete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ nodeIds: batch, confirm: true }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok) {
          deleted += data?.summary?.deleted ?? 0;
          failed += data?.summary?.failed ?? 0;
        } else {
          return { deleted, failed: failed + batch.length, ok: false, error: data?.error };
        }
      } catch (err) {
        if (err instanceof MissingAdminTokenError) {
          return { deleted, failed: failed + batch.length, ok: false, error: err.message };
        }
        return { deleted, failed: failed + batch.length, ok: false };
      }
    }
    return { deleted, failed, ok: true };
  };

  const handleBulkDelete = async () => {
    setIsBulkDeleting(true);
    const nodesToDelete = Array.from(selectedNodes);

    const { deleted, failed, error } = await postBulkDelete(nodesToDelete);
    setToast(`Deleted ${deleted} nodes${failed > 0 ? `, ${failed} failed` : ''}${error ? ` (${error})` : ''}`);

    setSelectedNodes(new Set());
    setIsBulkDeleting(false);
    setShowBulkDeleteConfirm(false);
    await fetchFleet();
  };

  // Delete non-active nodes (not healthy or syncing)
  const deleteNonActiveNodes = async () => {
    const nonActiveNodes = nodes.filter(n => n.status === 'offline' && n.block_height === 0);
    if (nonActiveNodes.length === 0) {
      setToast('No non-active nodes to remove');
      return;
    }

    const { deleted, failed, error } = await postBulkDelete(nonActiveNodes.map(n => n.id));
    setToast(`Removed ${deleted} non-active nodes${failed > 0 ? `, ${failed} failed` : ''}${error ? ` (${error})` : ''}`);

    await fetchFleet();
  };

  const filteredAndSortedNodes = useMemo(() => {
    let filtered = [...nodes];
    
    // Hide 0 block nodes by default
    if (!showZeroBlockNodes) {
      filtered = filtered.filter(n => n.block_height > 0);
    }
    
    if (roleFilter !== 'all') {
      filtered = filtered.filter(n => n.role === roleFilter);
    }
    
    if (statusFilter !== 'all') {
      filtered = filtered.filter(n => n.status === statusFilter);
    }
    
    filtered.sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'name':
          comparison = a.name.localeCompare(b.name);
          break;
        case 'status':
          comparison = a.status.localeCompare(b.status);
          break;
        case 'blockHeight':
          comparison = (a.block_height || 0) - (b.block_height || 0);
          break;
        case 'syncPercent':
          comparison = (a.sync_percent || 0) - (b.sync_percent || 0);
          break;
        case 'peers':
          comparison = (a.peer_count || 0) - (b.peer_count || 0);
          break;
        default:
          comparison = 0;
      }
      return sortDirection === 'asc' ? comparison : -comparison;
    });
    
    return filtered;
  }, [nodes, roleFilter, statusFilter, sortField, sortDirection, showZeroBlockNodes]);

  const activeIncidents = incidents.filter(i => i.status === 'active');
  const zeroBlockCount = nodes.filter(n => n.block_height === 0).length;

  // Client distribution for the donut chart in the header (Issue #100)
  const clientDistribution = useMemo(() => {
    const counts: Record<string, number> = {};
    nodes.forEach(n => {
      const ct = (n.client_type || 'unknown').toLowerCase();
      counts[ct] = (counts[ct] || 0) + 1;
    });
    const clientColors: Record<string, string> = {
      geth: 'var(--accent-blue)', 'geth-pr5': 'var(--accent-blue)', gp5: 'var(--accent-blue)', xdc: 'var(--accent-blue)',
      nethermind: 'var(--purple)', nm: 'var(--purple)',
      erigon: 'var(--warning)',
      reth: 'var(--success)',
      unknown: 'var(--text-secondary)',
    };
    const clientDisplayNames: Record<string, string> = {
      geth: 'Geth', 'geth-pr5': 'GP5', gp5: 'GP5', nethermind: 'Nethermind', nm: 'NM', erigon: 'Erigon', reth: 'Reth', xdc: 'XDC', unknown: 'Unknown',
    };
    return Object.entries(counts).map(([type, count]) => ({
      type: clientDisplayNames[type] || type,
      count,
      color: clientColors[type] || 'var(--text-secondary)',
      percentage: nodes.length > 0 ? (count / nodes.length) * 100 : 0,
    }));
  }, [nodes]);

  const handleSort = (field: string) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">{tr('fleet.title')}</h1>
            <p className="text-[var(--text-muted)] mt-1">{tr('fleet.subtitle')}</p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleRollingRestart}
              disabled={isRollingRestart || nodes.length === 0}
              className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/20 hover:bg-[var(--warning)]/20 transition-colors disabled:opacity-50"
              title="Queue rolling restart for active fleet nodes"
            >
              <Play className={`w-4 h-4 ${isRollingRestart ? 'animate-pulse' : ''}`} />
              {isRollingRestart ? 'Restarting…' : 'Rolling Restart'}
            </button>
            {selectedNodes.size > 0 && (
              <button
                ref={bulkDeleteButtonRef}
                onClick={() => setShowBulkDeleteConfirm(true)}
                className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--critical)] text-[var(--text-primary)] hover:bg-[var(--critical)]/90 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
                Delete {selectedNodes.size} nodes
              </button>
            )}
            {wsConnected && (
              <div className="flex items-center gap-2">
                <Wifi className="w-4 h-4 text-[var(--success)]" />
                <span className="text-sm text-[var(--success)]">Live</span>
              </div>
            )}
          </div>
        </div>

        {/* Fleet-wide CVE banner — flags nodes running vulnerable client builds (#705) */}
        <ClientCveAlert />

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="card-xdc">
            <div className="section-header mb-1">{tr('common.totalNodes')}</div>
            <div className="text-2xl font-medium font-mono-nums">{stats.totalNodes}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--success)]">{tr('common.healthy')}</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--success)]">{stats.healthyNodes}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--warning)]">{tr('fleet.degraded')}</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--warning)]">{stats.degradedNodes}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--critical)]">{tr('common.offline')}</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--critical)]">{stats.offlineNodes}</div>
          </div>
        </div>

        {/* Client Distribution — donut chart header (Issue #100) */}
        {!showSkeleton && clientDistribution.length > 0 && (
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
                <CircleDot className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">{tr('fleet.clientDistribution')}</h2>
                <p className="text-xs text-[var(--text-muted)]">{tr('fleet.clientDistributionHint')}</p>
              </div>
            </div>
            <ClientDistributionChart data={clientDistribution} total={stats.totalNodes} />
          </div>
        )}

        {/* Node Tier Cards — GoCloudX pricing-card pattern (Issue #81) */}
        {!showSkeleton && filteredAndSortedNodes.length > 0 && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">{tr('fleet.nodeTiers')}</h2>
                <p className="text-xs text-[var(--text-muted)]">Pricing-card comparison by sync status</p>
              </div>
              <span className="text-xs text-[var(--text-muted)]">
                {filteredAndSortedNodes.filter(n => getNodeTier(n) === 'synced').length} synced ·{' '}
                {filteredAndSortedNodes.filter(n => getNodeTier(n) === 'syncing').length} syncing ·{' '}
                {filteredAndSortedNodes.filter(n => getNodeTier(n) === 'offline').length} offline
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {[...filteredAndSortedNodes]
                .sort((a, b) => {
                  const order = { synced: 0, syncing: 1, offline: 2 };
                  return order[getNodeTier(a)] - order[getNodeTier(b)] || (b.block_height || 0) - (a.block_height || 0);
                })
                .slice(0, 8)
                .map(node => (
                  <NodeTierCard
                    key={node.id}
                    name={node.name}
                    clientType={node.client_type || 'unknown'}
                    blockHeight={node.block_height}
                    peers={node.peer_count}
                    syncPercent={node.sync_percent}
                    tier={getNodeTier(node)}
                    scoreGrade={getScoreGrade(node)}
                    onClick={() => router.push(`/nodes/${node.id}`)}
                  />
                ))}
            </div>
          </div>
        )}

        {/* Topology Mini-Map — SVG peer connections (Issue #100) */}
        {!showSkeleton && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">{tr('fleet.topology')}</h2>
                <p className="text-xs text-[var(--text-muted)]">{tr('fleet.topologyHint')}</p>
              </div>
              {topologyLoading && <RefreshCw className="w-4 h-4 text-[var(--text-muted)] animate-spin" />}
            </div>
            {topologyNodes.length > 0 ? (
              <TopologyMap nodes={topologyNodes} />
            ) : (
              <div className="card-xdc text-center py-8 text-[var(--text-muted)] text-sm">
                {topologyLoading ? 'Loading topology…' : 'No topology data available'}
              </div>
            )}
          </div>
        )}

        {/* Hardware/OS distribution (#1155) and archived nodes with Restore (#1154) */}
        {!showSkeleton && <HardwareDistributionPanel />}
        {!showSkeleton && <ArchivedNodesPanel onRestored={fetchFleet} />}

        {/* Comparison Mode — select 2-3 nodes side-by-side (Issue #100) */}
        {!showSkeleton && nodes.length > 0 && (
          <NodeComparison
            nodes={filteredAndSortedNodes.map(n => ({
              id: n.id,
              name: n.name,
              client_type: n.client_type,
              client_version: n.client_version,
              block_height: n.block_height,
              peer_count: n.peer_count,
              sync_percent: n.sync_percent,
              is_syncing: n.sync_percent < 99,
              cpu_percent: n.cpu_percent,
              memory_percent: n.memory_percent,
              disk_percent: n.disk_percent,
              is_active: n.status !== 'offline',
            }))}
          />
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center justify-between mb-6 flex-wrap gap-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
                  <Server className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">{tr('fleet.statusMatrix')}</h2>
                  <p className="text-xs text-[var(--text-muted)]">{filteredAndSortedNodes.length} nodes visible</p>
                </div>
              </div>
              
              <div className="flex gap-2 flex-wrap">
                {/* 0 Block Toggle */}
                <button
                  onClick={() => setShowZeroBlockNodes(!showZeroBlockNodes)}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm transition-colors ${
                    showZeroBlockNodes 
                      ? 'bg-[var(--warning)]/20 text-[var(--warning)] border border-[var(--warning)]/30' 
                      : 'bg-[var(--bg-hover)] text-[var(--text-muted)] border border-[var(--border-input)] hover:bg-[var(--bg-input)]'
                  }`}
                  title={showZeroBlockNodes ? 'Hide 0-block nodes' : `Show ${zeroBlockCount} 0-block nodes`}
                >
                  {showZeroBlockNodes ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                  {zeroBlockCount} 0-block
                </button>

                {/* Remove Non-Active Button */}
                <button
                  onClick={deleteNonActiveNodes}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[var(--critical)]/10 text-[var(--critical)] border border-[var(--critical)]/20 text-sm hover:bg-[var(--critical)]/20 transition-colors"
                  title="Remove offline nodes with 0 blocks"
                >
                  <Trash2 className="w-4 h-4" />
                  Clean Non-Active
                </button>

                <select
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value as NodeRole | 'all')}
                  aria-label="Filter by role"
                  className="bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
                >
                  <option value="all">{tr('fleet.allRoles')}</option>
                  <option value="masternode">Masternode</option>
                  <option value="fullnode">Fullnode</option>
                  <option value="archive">Archive</option>
                  <option value="rpc">RPC</option>
                </select>
                
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as NodeStatus | 'all')}
                  aria-label="Filter by status"
                  className="bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
                >
                  <option value="all">All Status</option>
                  <option value="online">Online</option>
                  <option value="degraded">Degraded</option>
                  <option value="offline">Offline</option>
                </select>
              </div>
            </div>
            
            {/* Mobile sort control */}
            <div className="md:hidden mb-3">
              <select
                value={`${sortField}-${sortDirection}`}
                onChange={(e) => {
                  const [field, dir] = e.target.value.split('-');
                  setSortField(field ?? 'name');
                  setSortDirection((dir ?? 'asc') as 'asc' | 'desc');
                }}
                aria-label="Sort nodes"
                className="w-full bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
              >
                <option value="name-asc">Name A–Z</option>
                <option value="name-desc">Name Z–A</option>
                <option value="status-asc">Status</option>
                <option value="blockHeight-desc">Block Height (high–low)</option>
                <option value="blockHeight-asc">Block Height (low–high)</option>
                <option value="syncPercent-desc">Sync % (high–low)</option>
                <option value="peers-desc">Peers (high–low)</option>
              </select>
            </div>

            {/* Mobile card stack — hidden at md+ */}
            <div className="md:hidden space-y-3">
              {showSkeleton ? (
                <div className="space-y-3">
                  {[...Array(3)].map((_, i) => (
                    <div key={i} className="border border-[var(--border-input)] rounded-xl p-4 space-y-2 animate-pulse">
                      <div className="h-4 bg-[var(--bg-input)] rounded-xl w-1/2" />
                      <div className="h-3 bg-[var(--bg-hover)] rounded-xl w-3/4" />
                    </div>
                  ))}
                </div>
              ) : filteredAndSortedNodes.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 py-8">
                  <Filter className={`${ICON_EMPTY} text-[var(--text-tertiary)]`} />
                  <div className="text-center">
                    <p className="text-[var(--text-primary)] font-medium">{stats.totalNodes} nodes hidden by current filters</p>
                    <button
                      onClick={() => {
                        setRoleFilter('all');
                        setStatusFilter('all');
                        setShowZeroBlockNodes(true);
                      }}
                      className="mt-2 px-3 py-1.5 bg-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/90 text-[var(--text-primary)] rounded-xl text-sm transition-colors"
                    >
                      Reset Filters
                    </button>
                  </div>
                </div>
              ) : (
                filteredAndSortedNodes.map((node) => (
                  <div
                    key={node.id}
                    role="group"
                    aria-label={node.name}
                    className="border border-[var(--border-input)] rounded-xl p-4 space-y-2 bg-[var(--bg-hover)]"
                  >
                    {/* Primary identifier */}
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <StatusDot status={node.status} />
                        <span className="font-medium text-[var(--text-primary)]">{node.name}</span>
                      </div>
                      <button
                        onClick={(e) => { e.stopPropagation(); toggleNodeSelection(node.id); }}
                        aria-label={selectedNodes.has(node.id) ? `Deselect ${node.name}` : `Select ${node.name}`}
                        className="min-w-[44px] min-h-[44px] flex items-center justify-center"
                      >
                        {selectedNodes.has(node.id) ? (
                          <CheckSquare className="w-4 h-4 text-[var(--accent-blue)]" />
                        ) : (
                          <Square className="w-4 h-4 text-[var(--text-tertiary)]" />
                        )}
                      </button>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Role</span>
                      <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">{node.role}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Location</span>
                      <span className="flex items-center gap-1 text-xs">
                        <MapPin className="w-3 h-3 text-[var(--text-tertiary)]" />
                        {node.location_city}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Block Height</span>
                      <span className="font-mono-nums">{(node.block_height || 0).toLocaleString()}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Sync</span>
                      <span className={node.sync_percent >= 99 ? 'text-[var(--success)]' : 'text-[var(--warning)]'}>
                        {(node.sync_percent || 0).toFixed(1)}%
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Peers</span>
                      <span className="font-mono-nums">{node.peer_count || 0}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">CPU / Mem / Disk</span>
                      <span className="text-xs">
                        <span className={(node.cpu_percent || 0) > 80 ? 'text-[var(--critical)]' : ''}>{Math.round(node.cpu_percent || 0)}%</span>
                        {' / '}
                        <span className={(node.memory_percent || 0) > 90 ? 'text-[var(--critical)]' : ''}>{Math.round(node.memory_percent || 0)}%</span>
                        {' / '}
                        <span className={(node.disk_percent || 0) > 85 ? 'text-[var(--warning)]' : ''}>{Math.round(node.disk_percent || 0)}%</span>
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Client</span>
                      <span className="px-2 py-0.5 rounded-xl text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20">
                        {(node.client_type || 'unknown')?.toUpperCase()}
                      </span>
                    </div>
                    {/* Action buttons — 44×44px touch targets */}
                    <div className="pt-2 border-t border-[var(--border-input)]">
                      <button
                        onClick={() => router.push(`/nodes/${node.id}`)}
                        aria-label={`View details for ${node.name}`}
                        className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-sm transition-colors"
                      >
                        <Eye className="w-4 h-4" />
                        View Details
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop table — hidden below md */}
            <div tabIndex={0} role="region" aria-label="fleet table" className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[800px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-2 text-xs font-medium text-[var(--text-muted)]">
                      <button
                        onClick={toggleSelectAll}
                        className="hover:text-[var(--text-primary)] transition-colors"
                        title={selectedNodes.size === filteredAndSortedNodes.length ? 'Deselect all' : 'Select all'}
                      >
                        {selectedNodes.size === filteredAndSortedNodes.length && filteredAndSortedNodes.length > 0 ? (
                          <CheckSquare className="w-4 h-4" />
                        ) : (
                          <Square className="w-4 h-4" />
                        )}
                      </button>
                    </th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => handleSort('status')}>Status</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => handleSort('name')}>Name</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Role</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Location</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => handleSort('blockHeight')}>Height</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => handleSort('syncPercent')}>Sync</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)]" onClick={() => handleSort('peers')}>Peers</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">CPU</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Mem</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Disk</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Client</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Version</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {showSkeleton ? (
                    <SkeletonTableRows colSpan={14} rows={5} />
                  ) : loading ? null : filteredAndSortedNodes.length === 0 ? (
                    <tr>
                      <td colSpan={14} className="py-8">
                        <div className="flex flex-col items-center justify-center gap-3">
                          <Filter className={`${ICON_EMPTY} text-[var(--text-muted)]`} />
                          <div className="text-center">
                            <p className="text-[var(--text-primary)] font-medium">{stats.totalNodes} nodes hidden by current filters</p>
                            <button
                              onClick={() => {
                                setRoleFilter('all');
                                setStatusFilter('all');
                                setShowZeroBlockNodes(true);
                              }}
                              className="mt-2 px-3 py-1.5 bg-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/90 text-[var(--text-primary)] rounded-xl text-sm transition-colors"
                            >
                              Reset Filters
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    filteredAndSortedNodes.map((node) => (
                      <tr
                        key={node.id}
                        className="hover:bg-[var(--bg-hover)] cursor-pointer"
                        onClick={() => router.push(`/nodes/${node.id}`)}
                      >
                        <td className="py-3 px-2" onClick={(e) => { e.stopPropagation(); toggleNodeSelection(node.id); }}>
                          {selectedNodes.has(node.id) ? (
                            <CheckSquare className="w-4 h-4 text-[var(--accent-blue)]" />
                          ) : (
                            <Square className="w-4 h-4 text-[var(--text-muted)]" />
                          )}
                        </td>
                        <td className="py-3 px-3">
                          <StatusDot status={node.status} />
                        </td>
                        <td className="py-3 px-3 font-medium">{node.name}</td>
                        <td className="py-3 px-3">
                          <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">{node.role}</span>
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-1 text-xs text-[var(--text-muted)]">
                            <MapPin className="w-3 h-3" />
                            {node.location_city}
                          </div>
                        </td>
                        <td className="py-3 px-3 font-mono-nums">{(node.block_height || 0).toLocaleString()}</td>
                        <td className="py-3 px-3">
                          <span className={node.sync_percent >= 99 ? 'text-[var(--success)]' : 'text-[var(--warning)]'} >
                            {(node.sync_percent || 0).toFixed(1)}%
                          </span>
                        </td>
                        <td className="py-3 px-3 font-mono-nums">{node.peer_count || 0}</td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-2">
                            <Cpu className="w-3 h-3 text-[var(--text-muted)]" />
                            <span className={(node.cpu_percent || 0) > 80 ? 'text-[var(--critical)]' : ''}>{Math.round(node.cpu_percent || 0)}%</span>
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-2">
                            <MemoryStick className="w-3 h-3 text-[var(--text-muted)]" />
                            <span className={(node.memory_percent || 0) > 90 ? 'text-[var(--critical)]' : ''}>{Math.round(node.memory_percent || 0)}%</span>
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-2">
                            <HardDrive className="w-3 h-3 text-[var(--text-muted)]" />
                            <span className={(node.disk_percent || 0) > 85 ? 'text-[var(--warning)]' : ''}>{Math.round(node.disk_percent || 0)}%</span>
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <span className="px-2 py-0.5 rounded-xl text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20">
                            {(node.client_type || 'unknown')?.toUpperCase()}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-xs text-[var(--text-muted)]" title={node.client_version}>
                          {node.client_version?.split('/')[0] || 'Unknown'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="space-y-4">
            {/* Active Incidents - Collapsible */}
            <div className="card-xdc">
              <div 
                className="flex items-center justify-between cursor-pointer"
                onClick={() => setIncidentsCollapsed(!incidentsCollapsed)}
              >
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[rgba(239,68,68,0.1)] flex items-center justify-center text-[var(--critical)]">
                    <AlertTriangle className={ICON_CARD} />
                  </div>
                  <div>
                    <h2 className="text-base font-medium text-[var(--text-primary)]">Active Incidents</h2>
                    <p className="text-xs text-[var(--text-muted)]">{activeIncidents.length} requiring attention</p>
                  </div>
                </div>
                <button type="button" aria-label="Toggle active incidents" aria-expanded={!incidentsCollapsed} className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors">
                  {incidentsCollapsed ? (
                    <ChevronDown className="w-5 h-5 text-[var(--text-muted)]" />
                  ) : (
                    <ChevronUp className="w-5 h-5 text-[var(--text-muted)]" />
                  )}
                </button>
              </div>
              
              {!incidentsCollapsed && (
                <div className="space-y-3 mt-4">
                  {activeIncidents.length === 0 ? (
                    <div className="text-center py-6 text-[var(--text-muted)]">
                      <CheckCircle2 className={`${ICON_EMPTY} mx-auto mb-2 text-[var(--success)]`} />
                      <p>All systems operational</p>
                    </div>
                  ) : (
                    activeIncidents.map(incident => (
                      <div key={incident.id} className="bg-[var(--bg-hover)] rounded-xl p-3 border border-[var(--border-subtle)]">
                        <div className="flex items-start justify-between mb-2">
                          <div className="flex items-center gap-2">
                            <SeverityBadge severity={incident.severity} />
                            <span className="text-sm font-medium">{incident.type}</span>
                          </div>
                          <span className="text-xs text-[var(--text-muted)]">{formatTimeAgo(incident.detected_at)}</span>
                        </div>
                        <p className="text-xs text-[var(--text-muted)] mb-2">{incident.description}</p>
                        <div className="flex items-center gap-2 text-xs">
                          <Server className="w-3 h-3 text-[var(--text-muted)]" />
                          <span>{incident.node_name}</span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>

            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(245,158,11,0.1)] flex items-center justify-center text-[var(--warning)]">
                  <Clock className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Health Score</h2>
                  <p className="text-xs text-[var(--text-muted)]">Fleet-wide health</p>
                </div>
              </div>
              
              <div className="text-center">
                <div className={`text-2xl font-medium font-mono-nums ${
                  stats.healthScore >= 90 ? 'text-[var(--success)]' :
                  stats.healthScore >= 70 ? 'text-[var(--warning)]' : 'text-[var(--critical)]'
                }`}>
                  {stats.healthScore}%
                </div>
                <div className="mt-2 h-2 bg-[var(--bg-input)] rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full ${
                      stats.healthScore >= 90 ? 'bg-[var(--success)]' :
                      stats.healthScore >= 70 ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'
                    }`}
                    style={{ width: `${stats.healthScore}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      
      {/* Bulk Delete Confirmation Dialog */}
      <BulkDeleteConfirmDialog
        isOpen={showBulkDeleteConfirm}
        nodeCount={selectedNodes.size}
        onConfirm={handleBulkDelete}
        onCancel={() => setShowBulkDeleteConfirm(false)}
        isLoading={isBulkDeleting}
        triggerButtonRef={bulkDeleteButtonRef}
      />

      {toast && <Toast message={toast} onClose={() => setToast(null)} />}
    </DashboardLayout>
  );
}
