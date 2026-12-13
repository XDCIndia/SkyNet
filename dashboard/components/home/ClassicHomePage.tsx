'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useVisibilityPolling } from '@/lib/hooks/useVisibilityPolling';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import dynamic from 'next/dynamic';
import DashboardLayout from '@/components/DashboardLayout';
import NetworkFilter from '@/components/NetworkFilter';
import { DashboardPageSkeleton } from '@/components/Skeleton';
import { formatTimeAgo } from '@/lib/formatters';
import { Term } from '@/components/ui/Glossary';
import { EmptyState } from '@/components/ui';
import { Toast, useToast } from '@/components/ui/Toast';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import ScrollReveal from '@/components/ScrollReveal';
import SectionNumber from '@/components/SectionNumber';
import BentoGrid from '@/components/BentoGrid';
import {
  Server,
  AlertTriangle,
  RefreshCw,
  Clock,
  ShieldAlert,
  Grid3X3,
  List,
  Search,
  ChevronDown,
  Settings,
  Zap,
  Hash,
  TrendingUp,
  Flame,
  Eye,
  EyeOff,
  ChevronRight,
  Trash2,
} from 'lucide-react';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// ---- dynamic imports (below-the-fold heavy components, #139) ----
// Loading fallbacks use the .skeleton shimmer sweep (#96).

const NodeCard = dynamic(() => import('@/components/home/NodeCard'), {
  ssr: false,
  loading: () => <div className="skeleton h-64 rounded-xl" />,
});

const NodeTable = dynamic(() => import('@/components/home/NodeTable'), {
  ssr: false,
  loading: () => <div className="skeleton h-96 rounded-xl" />,
});

const ClientDistributionChart = dynamic(() => import('@/components/ClientDistributionChart'), {
  ssr: false,
  loading: () => <div className="h-48 skeleton rounded-xl" />,
});

const IncidentsPanel = dynamic(() => import('@/components/IncidentsPanel'), {
  ssr: false,
  loading: () => <div className="skeleton h-32 rounded-xl" />,
});

const BlockFeed = dynamic(() => import('@/components/home/BlockFeed'), {
  ssr: false,
  loading: () => <div className="h-64 skeleton rounded-xl" />,
});

// Reduced from 10s → 60s: /api/v1/fleet/status is now backed by a 5s in-memory
// cache with in-flight dedup (withCacheMem). Polling every 60s eliminates tab-
// burst load while the cache absorbs any remaining concurrent requests. (#140)
const REFRESH_INTERVAL = 60; // 60 seconds

interface FleetData {
  totalNodes: number;
  healthyNodes: number;
  degradedNodes: number;
  offlineNodes: number;
  syncingNodes: number;
  healthScore: number;
  totalPeers: number;
  mainnetHead: number;
  apothemHead: number;
  avgSyncPercent: number;
  avgBlockHeight: number;
}

interface Node {
  id: string;
  name: string;
  host: string;
  role: string;
  status: 'healthy' | 'degraded' | 'syncing' | 'offline';
  blockHeight: number;
  blocksBehind: number;
  syncPercent: number;
  peerCount: number;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  clientVersion: string;
  lastSeen: string;
  ipv4?: string;
  ipv6?: string;
  os_info?: {
    type?: string;
    release?: string;
    arch?: string;
    kernel?: string;
  };
  client_type?: string;
  node_type?: string;
  network?: string;
  email?: string | null;
  telegram?: string | null;
  security_score?: number;
  security_issues?: string;
  stallHours?: number;
  stalledAtBlock?: number;
  prevBlock?: number;
  blockDiff?: number;
  networkHeight?: number;
  peakBlock?: number;
  dockerImage?: string;
}

interface Incident {
  id: number;
  node_id: string;
  node_name: string;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  detected_at: string;
}

interface HealthyPeersSummary {
  totalPeers: number;
  healthyPeers: number;
}

type FilterType = 'all' | 'healthy' | 'syncing' | 'behind' | 'active';
type ViewMode = 'grid' | 'table';
type SortField = keyof Node | 'security_score';
type SortDirection = 'asc' | 'desc';

interface NetworkStats {
  bestBlock: number;
  avgBlockTime: number;
  gasPrice: string;
  gasLimit: number;
  difficulty: string;
  activeNodes: number;
  tps: number;
  pendingTxs: number;
  epoch: {
    number: number;
    progress: number;
    blocksRemaining: number;
  };
  stale?: boolean;
}

// ---- utility functions (used in HomeContent filter/search logic) ----

const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours

function isNodeStale(node: Node): boolean {
  if (!node.lastSeen) return true;
  return Date.now() - new Date(node.lastSeen).getTime() > STALE_THRESHOLD_MS;
}

function parseOsFromClientVersion(clientVersion?: string): { type: string; arch: string } {
  if (!clientVersion) return { type: '', arch: '' };
  const match = clientVersion.match(/\/(linux|darwin|windows)-(amd64|arm64|x64|x86)/i);
  return match ? { type: (match[1] ?? '').toLowerCase(), arch: (match[2] ?? '').toLowerCase() } : { type: '', arch: '' };
}

function formatOSInfo(os_info?: Node['os_info'], clientVersion?: string): string {
  if (os_info?.type && os_info.type !== 'unknown') {
    const parts = [os_info.type];
    if (os_info.arch) parts.push(os_info.arch);
    if (os_info.release) parts.push(os_info.release);
    return parts.join(' / ');
  }
  const parsed = parseOsFromClientVersion(clientVersion);
  if (parsed.type) return `${parsed.type}${parsed.arch ? ' / ' + parsed.arch : ''}`;
  return 'Unknown';
}

// ---- above-the-fold components (eager) ----

// #96: last-updated indicator — pulse dot + relative seconds, shown per section
function LastUpdated({ seconds }: { seconds: number }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
      <span className="relative flex h-2 w-2">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
        <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]"></span>
      </span>
      <span className="font-mono-nums">{seconds}s ago</span>
    </span>
  );
}

// #96: section header — `// label` (via .section-label) + last-updated indicator
function SectionHeader({ label, lastUpdated }: { label: string; lastUpdated: number }) {
  return (
    <div className="flex items-center justify-between mb-4">
      <span className="section-label">{label}</span>
      <LastUpdated seconds={lastUpdated} />
    </div>
  );
}

// #96: full-bleed section band alternating --void / --surface backgrounds
function SectionBand({ index, children }: { index: number; children: React.ReactNode }) {
  const tone = index % 2 === 0 ? 'section-void' : 'section-surface';
  return (
    <section className={`${tone} -mx-4 lg:-mx-6 px-4 lg:px-6 py-6`}>
      {children}
    </section>
  );
}

// Network Health Banner Component
function NetworkHealthBanner({
  fleet,
  lastUpdated,
  masternodeCount = 108
}: { 
  fleet: FleetData;
  lastUpdated: number;
  masternodeCount?: number;
}) {
  const healthColor = fleet.healthScore >= 90 ? 'var(--success)' : fleet.healthScore >= 70 ? 'var(--warning)' : 'var(--critical)';
  
  return (
    <div className="card-raised">
      <div className="flex flex-col lg:flex-row lg:items-center gap-6">
        {/* Health Score */}
        <div className="flex items-center gap-4">
          <div className="relative">
            <svg width="80" height="80" viewBox="0 0 80 80" className="transform -rotate-90">
              <circle cx="40" cy="40" r="36" fill="none" stroke="var(--border-subtle)" strokeWidth="8"/>
              <circle 
                cx="40" 
                cy="40" 
                r="36" 
                fill="none" 
                stroke={healthColor}
                strokeWidth="8"
                strokeLinecap="round"
                strokeDasharray={`${2 * Math.PI * 36}`}
                strokeDashoffset={`${2 * Math.PI * 36 * (1 - fleet.healthScore / 100)}`}
                className="transition-all duration-500"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-2xl font-medium font-mono-nums" style={{ color: healthColor }}>
                {fleet.healthScore}
              </span>
              <span className="text-xs text-[var(--text-tertiary)]">HEALTH</span>
            </div>
          </div>
          
          <div>
            <h1 className="text-base font-medium text-[var(--text-primary)]">Network Health</h1>
            <p className="text-sm text-[var(--text-tertiary)]">
              {lastUpdated < 3 && (
                <span className="inline-flex items-center gap-1">
                  <span className="relative flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]"></span>
                  </span>
                  <span className="text-[var(--success)] text-xs">Live</span>
                </span>
              )}
            </p>
          </div>
        </div>
        
        {/* Stats Row */}
        <div className="flex-1 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
          <StatBox label="Total Nodes" value={fleet.totalNodes} />
          <StatBox label="Healthy" value={fleet.healthyNodes} color="var(--success)" />
          <StatBox label="Syncing" value={fleet.syncingNodes} color="var(--warning)" />
          <StatBox label="Offline" value={fleet.offlineNodes} color="var(--critical)" />
          <StatBox label="Total Peers" value={fleet.totalPeers} />
          <StatBox 
            label="Mainnet Tip" 
            value={fleet.mainnetHead > 0 ? fleet.mainnetHead.toLocaleString() : '—'} 
            isNumber={false}
          />
          <StatBox 
            label="Apothem Tip" 
            value={fleet.apothemHead > 0 ? fleet.apothemHead.toLocaleString() : '—'} 
            isNumber={false}
          />
          <StatBox 
            label="Avg Sync" 
            value={`${fleet.avgSyncPercent.toFixed(1)}%`}
            isNumber={false}
            color={fleet.avgSyncPercent >= 90 ? 'var(--success)' : fleet.avgSyncPercent >= 50 ? 'var(--warning)' : 'var(--critical)'}
          />
        </div>
      </div>
    </div>
  );
}

// Network Stats Bar Component - ethstats-style
function NetworkStatsBar({
  stats,
  lastUpdated,
  stale = false,
}: {
  stats: NetworkStats | null;
  lastUpdated: number;
  stale?: boolean;
}) {
  if (!stats) return null;

  return (
    <div>
      {stale && (
        <div className="flex items-center gap-2 px-4 py-2.5 mb-2 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30 text-[var(--warning)] text-xs">
          <span>&#9888;</span>
          <span>Network stats are temporarily unavailable. Showing last known values — retrying automatically.</span>
        </div>
      )}
    <div className={`bg-[var(--raised)] rounded-xl p-4 border border-[var(--border-card-new)]${stale ? ' opacity-60' : ''}`}>
      {/* Top Row */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-4">
        {/* Best Block */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--accent-blue)]/10">
            <Hash className="w-4 h-4 text-[var(--accent-blue)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Best Block</p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.bestBlock.toLocaleString()}
            </p>
          </div>
          <span className="relative flex h-2 w-2 ml-auto">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]"></span>
          </span>
        </div>

        {/* Avg Block Time */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--success)]/10">
            <Clock className="w-4 h-4 text-[var(--success)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Avg Block Time</p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.avgBlockTime.toFixed(1)}s
            </p>
          </div>
        </div>

        {/* Gas Price */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--warning)]/10">
            <Zap className="w-4 h-4 text-[var(--warning)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">
              <Term name="gas">Gas</Term> Price
            </p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.gasPrice}
            </p>
          </div>
        </div>

        {/* Active Nodes */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--purple)]/10">
            <Server className="w-4 h-4 text-[var(--purple)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Active Nodes</p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.activeNodes}
            </p>
          </div>
        </div>

        {/* TPS */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--pink)]/10">
            <TrendingUp className="w-4 h-4 text-[var(--pink)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">TPS</p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.tps.toFixed(1)}
            </p>
          </div>
        </div>

        {/* Pending Txs */}
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[var(--bg-hover)]">
            <Flame className="w-4 h-4 text-[var(--text-tertiary)]" />
          </div>
          <div>
            <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Pending</p>
            <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
              {stats.pendingTxs}
            </p>
          </div>
        </div>
      </div>

      {/* Bottom Row - Epoch Info */}
      <div className="flex flex-wrap items-center gap-4 pt-3 border-t border-[var(--border-subtle)]">
        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--text-tertiary)]"><Term name="epoch">Epoch</Term></span>
          <span className="text-sm font-medium text-[var(--accent-blue)] font-mono-nums">{stats.epoch.number.toLocaleString()}</span>
        </div>
        
        <div className="flex items-center gap-2 flex-1 max-w-[200px]">
          <span className="text-xs text-[var(--text-tertiary)]">Progress</span>
          <div className="flex-1 h-1.5 bg-[var(--bg-hover)] rounded-full overflow-hidden">
            <div 
              className="h-full bg-[var(--accent-blue)] rounded-full transition-all duration-500"
              style={{ width: `${stats.epoch.progress}%` }}
            />
          </div>
          <span className="text-xs text-[var(--text-primary)] font-mono-nums">{stats.epoch.progress}%</span>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-[var(--text-tertiary)]">Remaining</span>
          <span className="text-sm font-medium text-[var(--text-primary)] font-mono-nums">{stats.epoch.blocksRemaining} blocks</span>
        </div>

        <div className="flex items-center gap-2 ml-auto">
          <span className="text-xs text-[var(--text-tertiary)]">Difficulty</span>
          <span className="text-sm font-medium text-[var(--text-primary)] font-mono-nums">{stats.difficulty}</span>
        </div>

        {lastUpdated < 3 && !stale && (
          <span className="text-xs text-[var(--success)]">● Live</span>
        )}
        {stale && (
          <span className="text-xs text-[var(--warning)]">● Stale</span>
        )}
      </div>
    </div>
    </div>
  );
}

function StatBox({ 
  label, 
  value, 
  color,
  isNumber = true,
  icon
}: { 
  label: string; 
  value: string | number;
  color?: string;
  isNumber?: boolean;
  icon?: React.ReactNode;
}) {
  return (
    <div className="bg-[var(--bg-hover)] rounded-xl p-3 text-center">
      <div className={`text-base font-medium font-mono-nums ${color ? '' : 'text-[var(--text-primary)]'}`} style={{ color }}>
        {value}
      </div>
      <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider flex items-center justify-center gap-1">
        {icon}
        {label}
      </div>
    </div>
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

// Collapsible Active Incidents Timeline
function IncidentsStrip({ incidents, isCollapsed, onToggle }: { incidents: Incident[]; isCollapsed: boolean; onToggle: () => void }) {
  if (incidents.length === 0) return null;
  
  return (
    <div className="card-raised mb-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <ShieldAlert className={`${ICON_CARD} text-[var(--critical)]`} />
          <h2 className="text-base font-medium text-[var(--text-primary)]">Active Incidents</h2>
          <span className="px-2 py-0.5 bg-[var(--critical)]/10 text-[var(--critical)] rounded-xl text-xs font-medium">
            {incidents.length}
          </span>
        </div>
        <button
          onClick={onToggle}
          className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
          title={isCollapsed ? "Expand" : "Collapse"}
        >
          {isCollapsed ? (
            <ChevronRight className="w-4 h-4 text-[var(--text-tertiary)]" />
          ) : (
            <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
          )}
        </button>
      </div>
      
      {!isCollapsed && (
        <div className="space-y-0 max-h-[300px] overflow-y-auto">
          {incidents.map((incident, idx) => (
            <div key={incident.id} className="flex gap-3 relative">
              {/* Timeline line */}
              {idx < incidents.length - 1 && (
                <div className="absolute left-[11px] top-6 bottom-0 w-px bg-[var(--bg-hover)]" />
              )}
              {/* Dot */}
              <div className="flex-shrink-0 mt-1.5">
                <div className={`w-[10px] h-[10px] rounded-full border-2 ${
                  incident.severity === 'critical' ? 'border-[var(--critical)] bg-[var(--critical)]/30' :
                  incident.severity === 'warning' ? 'border-[var(--warning)] bg-[var(--warning)]/30' :
                  'border-[var(--accent-blue)] bg-[var(--accent-blue)]/30'
                }`} />
              </div>
              {/* Content */}
              <div className="flex-1 pb-4">
                <div className="flex items-center gap-2 mb-0.5">
                  <SeverityBadge severity={incident.severity} />
                  <span className="text-xs text-[var(--text-tertiary)]">{formatTimeAgo(incident.detected_at)}</span>
                </div>
                <p className="text-sm font-medium text-[var(--text-primary)]">{incident.title}</p>
                <p className="text-xs text-[var(--text-tertiary)]">{incident.node_name}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Filter Bar
// Dropdown filter component
function DropdownFilter({ label, value, options, onChange }: { 
  label: string; value: string; options: string[]; onChange: (v: string) => void;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="px-2 py-1.5 rounded-xl text-sm bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
    >
      <option value="all">{label}: All</option>
      {options.map(opt => (
        <option key={opt} value={opt}>{opt}</option>
      ))}
    </select>
  );
}

function FilterBar({ 
  activeFilter, 
  onFilterChange,
  counts,
  clientFilter,
  onClientFilterChange,
  osFilter,
  onOsFilterChange,
  clients,
  osList,
  showZeroBlockNodes,
  onToggleZeroBlockNodes,
}: { 
  activeFilter: FilterType;
  onFilterChange: (filter: FilterType) => void;
  counts: Record<FilterType, number>;
  clientFilter: string;
  onClientFilterChange: (v: string) => void;
  osFilter: string;
  onOsFilterChange: (v: string) => void;
  clients: string[];
  osList: string[];
  showZeroBlockNodes: boolean;
  onToggleZeroBlockNodes: () => void;
}) {
  const filters: { key: FilterType; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'healthy', label: 'Healthy' },
    { key: 'syncing', label: 'Syncing' },
    { key: 'behind', label: 'Behind' },
    { key: 'active', label: 'Active Only' },
  ];
  
  return (
    <div className="flex flex-wrap items-center gap-2 pb-2">
      <span className="text-sm text-[var(--text-tertiary)] mr-1">Status:</span>
      {filters.map(({ key, label }) => (
        <button
          key={key}
          onClick={() => onFilterChange(key)}
          className={`px-3 py-1.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
            activeFilter === key
              ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] border border-[var(--accent-blue)]/30'
              : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] border border-transparent'
          }`}
        >
          {label}
          <span className={`ml-2 px-1.5 py-0.5 rounded-xl text-xs ${
            activeFilter === key ? 'bg-[var(--accent-blue)]/20' : 'bg-[var(--bg-hover)]'
          }`}>
            {counts[key]}
          </span>
        </button>
      ))}
      <span className="mx-1 text-[var(--border-subtle)]">|</span>
      <DropdownFilter label="Client" value={clientFilter} options={clients} onChange={onClientFilterChange} />
      <DropdownFilter label="OS" value={osFilter} options={osList} onChange={onOsFilterChange} />
      
      {/* Zero Block Nodes Toggle */}
      <button
        onClick={onToggleZeroBlockNodes}
        className={`px-3 py-1.5 rounded-xl text-sm font-medium transition-colors flex items-center gap-1.5 ${
          showZeroBlockNodes
            ? 'bg-[var(--warning)]/20 text-[var(--warning)] border border-[var(--warning)]/30'
            : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] border border-transparent'
        }`}
        title={showZeroBlockNodes ? "Hide 0 block nodes" : "Show 0 block nodes"}
      >
        {showZeroBlockNodes ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
        0 Block Nodes
      </button>
    </div>
  );
}

// Bulk Actions Bar
function BulkActionsBar({ 
  selectedCount,
  onClearSelection,
  onDeleteSelected,
}: { 
  selectedCount: number;
  onClearSelection: () => void;
  onDeleteSelected: () => void;
}) {
  if (selectedCount === 0) return null;
  
  return (
    <div className="flex items-center justify-between px-4 py-3 mb-4 bg-[var(--accent-blue)]/10 border border-[var(--accent-blue)]/30 rounded-xl">
      <div className="flex items-center gap-3">
        <span className="text-sm font-medium text-[var(--accent-blue)]">
          {selectedCount} node{selectedCount !== 1 ? 's' : ''} selected
        </span>
        <button
          onClick={onClearSelection}
          className="text-xs text-[var(--text-tertiary)] hover:text-[var(--text-primary)] underline"
        >
          Clear selection
        </button>
      </div>
      
      <div className="flex items-center gap-2">
        <button
          disabled
          title="Coming soon"
          className="px-3 py-1.5 text-xs bg-[var(--bg-hover)] text-[var(--text-tertiary)] rounded-xl cursor-not-allowed flex items-center gap-1"
        >
          <RefreshCw className="w-3 h-3" />
          Restart
        </button>
        <button
          disabled
          title="Coming soon"
          className="px-3 py-1.5 text-xs bg-[var(--bg-hover)] text-[var(--text-tertiary)] rounded-xl cursor-not-allowed flex items-center gap-1"
        >
          <Settings className="w-3 h-3" />
          Update
        </button>
        <button
          onClick={onDeleteSelected}
          className="px-3 py-1.5 text-xs bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-xl transition-colors flex items-center gap-1"
        >
          <Trash2 className="w-3 h-3" />
          Delete
        </button>
      </div>
    </div>
  );
}

// Loading State — #96: shimmer skeletons while data loads
function LoadingState() {
  return (
    <DashboardLayout>
      <div className="card-raised mb-6 h-32" aria-busy="true" aria-label="Loading dashboard…">
        <div className="flex items-center gap-4">
          <div className="w-20 h-20 rounded-full skeleton"></div>
          <div className="space-y-2 flex-1">
            <div className="w-32 h-6 skeleton rounded-xl"></div>
            <div className="w-48 h-4 skeleton rounded-xl"></div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map(i => (
          <div key={i} className="card-raised h-48">
            <div className="w-full h-full skeleton rounded-xl"></div>
          </div>
        ))}
      </div>
    </DashboardLayout>
  );
}

function HomeContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [fleet, setFleet] = useState<FleetData | null>(null);
  const [nodes, setNodes] = useState<Node[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [peers, setPeers] = useState<HealthyPeersSummary | null>(null);
  const [networkStats, setNetworkStats] = useState<NetworkStats | null>(null);
  const [networkStatsStale, setNetworkStatsStale] = useState(false);
  const [filter, setFilter] = useState<FilterType>('all'); // Default to 'all' — show every node including block=0
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState(0);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { toast, showToast, clearToast } = useToast();
  const [networkFilter, setNetworkFilter] = useState(() => searchParams.get('network') || 'all');
  const [clientFilter, setClientFilter] = useState(() => searchParams.get('client') || 'all');
  const [osFilter, setOsFilter] = useState('all');
  
  // New state for features
  const [showZeroBlockNodes, setShowZeroBlockNodes] = useState(true);
  const [incidentsCollapsed, setIncidentsCollapsed] = useState(false);
  
  // Sorting
  const [sortField, setSortField] = useState<SortField>('blockHeight');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');

  // Sync filters to URL query string
  useEffect(() => {
    const params = new URLSearchParams();
    if (networkFilter !== 'all') params.set('network', networkFilter);
    if (clientFilter !== 'all') params.set('client', clientFilter);
    const qs = params.toString();
    const newUrl = qs ? `?${qs}` : window.location.pathname;
    window.history.replaceState(null, '', newUrl);
  }, [networkFilter, clientFilter]);
  
  // Selection
  const [selectedNodes, setSelectedNodes] = useState<Set<string>>(new Set());
  
  // Debounced search
  const [debouncedSearch, setDebouncedSearch] = useState('');
  
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchData = useCallback(async () => {
    try {
      setError(null);
      
      // Fetch fleet status
      const fleetRes = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
      if (fleetRes.ok) {
        const json = await fleetRes.json();
        const d = json.data || json;
        const counts = d.nodeCounts || d.nodes || {};
        
        // Get nodes array from API, map camelCase→snake_case, filter stale
        const nodeArr: Node[] = (Array.isArray(d.nodes) ? d.nodes : []).map((n: any) => ({
          ...n,
          client_type: n.client_type || n.clientType || 'unknown',
          node_type: n.node_type || n.nodeType || 'fullnode',
          network: n.network || 'mainnet',
        })).filter((n: Node) => !isNodeStale(n));
        
        // Count nodes by status
        const countHealthy = nodeArr.filter(n => n.status === 'healthy').length;
        const countSyncing = nodeArr.filter(n => n.status === 'syncing').length;
        const countOffline = nodeArr.filter(n => n.status === 'offline').length;
        const countDegraded = nodeArr.filter(n => n.status === 'degraded').length;
        
        setFleet({
          totalNodes: nodeArr.length,
          healthyNodes: countHealthy,
          degradedNodes: countDegraded,
          offlineNodes: countOffline,
          syncingNodes: countSyncing,
          healthScore: d.healthScore || 0,
          totalPeers: 0,
          mainnetHead: d.networkHeights?.mainnet || d.maxBlockHeight || 0,
          apothemHead: d.networkHeights?.apothem || 0,
          avgSyncPercent: nodeArr.length > 0 ? nodeArr.reduce((s, n) => s + (n.syncPercent || 0), 0) / nodeArr.length : 0,
          avgBlockHeight: d.avgBlockHeight || 0,
        });
        
        setNodes(nodeArr);
        const inc = d.incidents;
        setIncidents(inc?.active || (Array.isArray(inc) ? inc : []));
      }
      
      // Fetch healthy peers summary
      const peersRes = await fetch('/api/v1/peers/healthy', { cache: 'no-store' });
      if (peersRes.ok) {
        const peersData = await peersRes.json();
        setPeers({
          totalPeers: peersData.totalPeers,
          healthyPeers: peersData.healthyPeers,
        });
      }

      // Fetch network stats
      const networkRes = await fetch('/api/v1/network/stats', { cache: 'no-store' });
      if (networkRes.ok) {
        const networkData = await networkRes.json();
        setNetworkStats(networkData);
        setNetworkStatsStale(!!networkData.stale);
      } else {
        setNetworkStatsStale(true);
      }
      
      setLastUpdated(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch data');
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial fetch + auto-refresh (visibility-aware to avoid background polling)
  useVisibilityPolling(fetchData, REFRESH_INTERVAL * 1000);

  // Countdown timer
  useEffect(() => {
    const countdownId = setInterval(() => {
      setLastUpdated(prev => prev + 1);
    }, 1000);
    return () => clearInterval(countdownId);
  }, []);
  
  // Auto-switch to table view when nodes > 10
  useEffect(() => {
    if (nodes.length > 10 && viewMode === 'grid') {
      setViewMode('table');
    }
  }, [nodes.length]);

  // Network-filtered nodes (global filter)
  const globalFilteredNodes = useMemo(() => {
    if (networkFilter === 'all') return nodes;
    return nodes.filter(n => {
      const network = (n as any).network || 'mainnet';
      return network === networkFilter;
    });
  }, [nodes, networkFilter]);

  // Client distribution for donut chart
  const clientDistribution = useMemo(() => {
    const clientColors: Record<string, string> = {
      geth:       '#2563EB', // Blue
      erigon:     '#EA580C', // Orange
      nethermind: '#7C3AED', // Purple
      reth:       '#16A34A', // Green
      xdc:        'var(--accent-blue)', // XDC blue
      unknown:    'var(--text-secondary)', // Gray
    };
    const clientDisplayNames: Record<string, string> = {
      geth:       'Geth',
      erigon:     'Erigon',
      nethermind: 'Nethermind',
      reth:       'Reth',
      xdc:        'XDC',
      unknown:    'Unknown',
    };
    const clientIcons: Record<string, string> = {
      geth:       '🔷',
      erigon:     '🔶',
      nethermind: '🟣',
      reth:       '🟢',
      xdc:        '⚡',
      unknown:    '⚪',
    };
    // Normalize: geth-pr5 and other geth variants → 'geth'
    const normalizeClient = (ct: string): string => {
      if (ct === 'geth-pr5' || ct === 'geth-xdc') return 'geth';
      return ct;
    };
    const counts: Record<string, number> = {};
    globalFilteredNodes.forEach(n => {
      const ct = normalizeClient((n.client_type || 'unknown').toLowerCase());
      counts[ct] = (counts[ct] || 0) + 1;
    });
    return Object.entries(counts)
      .sort(([,a], [,b]) => b - a)
      .map(([type, count]) => ({
        type: clientDisplayNames[type] || type,
        count,
        color: clientColors[type] || 'var(--text-secondary)',
        icon: clientIcons[type] || '⚪',
        percentage: globalFilteredNodes.length > 0 ? (count / globalFilteredNodes.length) * 100 : 0,
      }));
  }, [globalFilteredNodes]);

  // OS distribution — uses os_release for precise distro label (Ubuntu 22.04, Alpine 3.20, etc.)
  const osDistribution = useMemo(() => {
    // Parse a meaningful short label from os_release string
    const parseOsLabel = (osRelease?: string, osType?: string): string => {
      const r = (osRelease || '').trim();
      if (!r) {
        // Fall back to osType or parse from clientVersion
        const t = (osType || '').toLowerCase();
        if (t === 'linux') return 'Linux';
        if (t === 'darwin') return 'macOS';
        if (t === 'windows') return 'Windows';
        return 'Unknown';
      }
      // Alpine Linux v3.20.x → Alpine 3.20
      const alpine = r.match(/Alpine Linux v?(\d+\.\d+)/i);
      if (alpine) return `Alpine ${alpine[1]}`;
      // Ubuntu 22.04.x LTS → Ubuntu 22.04
      const ubuntu = r.match(/Ubuntu (\d+\.\d+)/i);
      if (ubuntu) return `Ubuntu ${ubuntu[1]}`;
      // Debian GNU/Linux 12 → Debian 12
      const debian = r.match(/Debian[^0-9]*(\d+)/i);
      if (debian) return `Debian ${debian[1]}`;
      // CentOS/RHEL
      const centos = r.match(/(CentOS|Rocky|AlmaLinux)[^0-9]*(\d+)/i);
      if (centos) return `${centos[1]} ${centos[2]}`;
      // Trim overly long strings
      return r.length > 20 ? r.substring(0, 20) : r;
    };
    const osColors: Record<string, string> = {
      'Ubuntu 22.04': '#E95420',
      'Ubuntu 24.04': '#DD4814',
      'Ubuntu 20.04': '#F77F00',
      'Alpine 3.20':  '#0D597F',
      'Alpine 3.19':  '#0D597F',
      'Alpine 3.18':  '#0A4F70',
      'Debian 12':    '#A80030',
      'Debian 11':    '#A80030',
      'Linux':        'var(--warning)',
      'macOS':        'var(--text-muted)',
      'Windows':      'var(--accent-blue)',
      'Unknown':      'var(--text-secondary)',
    };
    const osIcons: Record<string, string> = {
      'Ubuntu 22.04': '🐧',
      'Ubuntu 24.04': '🐧',
      'Ubuntu 20.04': '🐧',
      'Alpine 3.20':  '🐳',
      'Alpine 3.19':  '🐳',
      'Alpine 3.18':  '🐳',
      'Debian 12':    '🐧',
      'Debian 11':    '🐧',
      'Linux':        '🐧',
      'macOS':        '🍎',
      'Windows':      '🪟',
      'Unknown':      '❓',
    };
    const counts: Record<string, number> = {};
    globalFilteredNodes.forEach(n => {
      const label = parseOsLabel(n.os_info?.release, n.os_info?.type)
        || parseOsFromClientVersion(n.clientVersion).type
        || 'Unknown';
      counts[label] = (counts[label] || 0) + 1;
    });
    return Object.entries(counts)
      .sort(([,a], [,b]) => b - a)
      .map(([type, count]) => ({
        type,
        count,
        color: osColors[type] || 'var(--text-secondary)',
        icon: osIcons[type] || '🐧',
        percentage: globalFilteredNodes.length > 0 ? (count / globalFilteredNodes.length) * 100 : 0,
      }));
  }, [globalFilteredNodes]);

  // Version distribution (per client)
  const versionDistribution = useMemo(() => {
    const versions: Record<string, number> = {};
    globalFilteredNodes.forEach(n => {
      const ver = n.clientVersion || 'Unknown';
      // Shorten version string
      const short = ver.length > 30 ? ver.substring(0, 30) + '…' : ver;
      versions[short] = (versions[short] || 0) + 1;
    });
    return Object.entries(versions)
      .sort(([,a], [,b]) => b - a)
      .map(([version, count]) => ({ version, count }));
  }, [globalFilteredNodes]);

  // #96 (// storage): fleet-wide disk usage summary from per-node telemetry
  const storageStats = useMemo(() => {
    const withDisk = globalFilteredNodes.filter(n => typeof n.diskPercent === 'number');
    const avg = withDisk.length > 0
      ? withDisk.reduce((s, n) => s + (n.diskPercent || 0), 0) / withDisk.length
      : 0;
    const max = withDisk.length > 0
      ? Math.max(...withDisk.map(n => n.diskPercent || 0))
      : 0;
    const hot = withDisk.filter(n => (n.diskPercent || 0) >= 85).length;
    return { avg, max, hot, count: withDisk.length };
  }, [globalFilteredNodes]);

  // Filter and sort nodes
  const filteredNodes = useMemo(() => {
    let result = globalFilteredNodes.filter(node => {
      // Zero block nodes filter - hide by default
      if (!showZeroBlockNodes && node.blockHeight === 0) {
        return false;
      }
      
      // Status filter (stale nodes already filtered out at fetch time)
      switch (filter) {
        case 'healthy':
          if (node.status !== 'healthy') return false;
          break;
        case 'syncing':
          if (node.status !== 'syncing') return false;
          break;
        case 'behind':
          if (node.blocksBehind <= 0) return false;
          break;
        case 'active':
          // Show only healthy and syncing (exclude offline and degraded)
          if (node.status !== 'healthy' && node.status !== 'syncing') return false;
          break;
      }
      
      // Client type filter
      if (clientFilter !== 'all') {
        if ((node.client_type || 'unknown').toLowerCase() !== clientFilter) return false;
      }
      
      // OS filter
      if (osFilter !== 'all') {
        const nodeOs = (node.os_info?.type && node.os_info.type !== 'unknown') ? node.os_info.type : (parseOsFromClientVersion(node.clientVersion).type || '');
        if (nodeOs !== osFilter) return false;
      }

      // Search filter
      if (debouncedSearch) {
        const query = debouncedSearch.toLowerCase();
        const searchable = [
          node.name,
          node.host,
          node.ipv4,
          node.ipv6,
          node.clientVersion,
          node.client_type,
          node.node_type,
          formatOSInfo(node.os_info, node.clientVersion),
        ].filter(Boolean).join(' ').toLowerCase();
        
        if (!searchable.includes(query)) return false;
      }
      
      return true;
    });
    
    // Sort
    result.sort((a, b) => {
      let aVal: any = a[sortField];
      let bVal: any = b[sortField];
      
      // Handle nested fields
      if (sortField === 'security_score') {
        aVal = a.security_score ?? 0;
        bVal = b.security_score ?? 0;
      }
      
      if (aVal === null || aVal === undefined) aVal = sortDirection === 'asc' ? Infinity : -Infinity;
      if (bVal === null || bVal === undefined) bVal = sortDirection === 'asc' ? Infinity : -Infinity;
      
      if (typeof aVal === 'string') {
        const comparison = aVal.localeCompare(bVal);
        return sortDirection === 'asc' ? comparison : -comparison;
      }
      
      const comparison = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
      return sortDirection === 'asc' ? comparison : -comparison;
    });
    
    return result;
  }, [globalFilteredNodes, filter, debouncedSearch, sortField, sortDirection, clientFilter, osFilter, showZeroBlockNodes]);

  // Calculate filter counts (stale nodes already filtered out at fetch time)
  // Unique client types and OS types for filter dropdowns
  const uniqueClients = useMemo(() => {
    const set = new Set(nodes.map(n => (n.client_type || 'unknown').toLowerCase()).filter(Boolean));
    return Array.from(set).sort();
  }, [nodes]);

  const uniqueOS = useMemo(() => {
    const set = new Set(nodes.map(n => {
      const os = n.os_info?.type && n.os_info.type !== 'unknown' ? n.os_info.type : parseOsFromClientVersion(n.clientVersion).type;
      return os || '';
    }).filter(Boolean));
    return Array.from(set).sort();
  }, [nodes]);

  const filterCounts: Record<FilterType, number> = {
    all: globalFilteredNodes.filter(n => showZeroBlockNodes || n.blockHeight > 0).length,
    healthy: globalFilteredNodes.filter(n => (showZeroBlockNodes || n.blockHeight > 0) && n.status === 'healthy').length,
    syncing: globalFilteredNodes.filter(n => (showZeroBlockNodes || n.blockHeight > 0) && n.status === 'syncing').length,
    behind: globalFilteredNodes.filter(n => (showZeroBlockNodes || n.blockHeight > 0) && n.blocksBehind > 0).length,
    active: globalFilteredNodes.filter(n => (showZeroBlockNodes || n.blockHeight > 0) && (n.status === 'healthy' || n.status === 'syncing')).length,
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const handleSelectNode = (nodeId: string, selected: boolean) => {
    const newSet = new Set(selectedNodes);
    if (selected) {
      newSet.add(nodeId);
    } else {
      newSet.delete(nodeId);
    }
    setSelectedNodes(newSet);
  };

  const handleSelectAll = (selected: boolean) => {
    if (selected) {
      setSelectedNodes(new Set(filteredNodes.map(n => n.id)));
    } else {
      setSelectedNodes(new Set());
    }
  };

  const handleClearSelection = () => {
    setSelectedNodes(new Set());
  };

  const handleBulkDelete = async () => {
    if (selectedNodes.size === 0) return;
    
    setDeleting(true);
    try {
      // v1 bulk-delete requires auth: send the operator admin token (#377).
      // Never hardcode API keys in client code — they ship in the browser bundle.
      const response = await fetchWithAdminAuth('/api/v1/nodes/bulk-delete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          nodeIds: Array.from(selectedNodes),
          confirm: true,
        }),
      });

      const result = await response.json();

      if (response.ok && result.success) {
        // Refresh data
        await fetchData();
        setSelectedNodes(new Set());
        setShowDeleteConfirm(false);
        // Show success message
        showToast(`Successfully deleted ${result.summary.deleted} node(s)`, 'success');
      } else {
        showToast(`Delete failed: ${result.error || 'Unknown error'}`, 'error');
      }
    } catch (error: any) {
      if (error instanceof MissingAdminTokenError) {
        showToast(error.message, 'error');
      } else {
        showToast(`Delete failed: ${error.message}`, 'error');
      }
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return <LoadingState />;
  }

  return (
    <DashboardLayout>
          {error && (
            <div className="mb-6 p-4 rounded-xl bg-[rgba(239,68,68,0.1)] border border-[rgba(239,68,68,0.3)] text-[var(--critical)]">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5" />
                <span>{error}</span>
              </div>
            </div>
          )}

          {/* // capabilities — bento grid feature cards (Issue #78) */}
          <section className="mb-2">
            <BentoGrid
              totalNodes={fleet?.totalNodes || 0}
              healthyNodes={fleet?.healthyNodes || 0}
              healthScore={fleet?.healthScore || 0}
              totalPeers={peers?.totalPeers || 0}
              clientDistribution={clientDistribution.map(c => ({ type: c.type, count: c.count, color: c.color }))}
            />
          </section>

          {/* // blockchain — best block, block time, gas, TPS, epoch */}
          <SectionBand index={0}>
            <div className="relative">
              <SectionNumber number={1} />
              <ScrollReveal delay={0}>
                <SectionHeader label="blockchain" lastUpdated={lastUpdated} />
              </ScrollReveal>
              <ScrollReveal delay={0.1}>
                {networkStats && (
                  <NetworkStatsBar
                    stats={networkStats}
                    lastUpdated={lastUpdated}
                    stale={networkStatsStale}
                  />
                )}
                {!networkStats && networkStatsStale && (
                  <div className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30 text-[var(--warning)] text-xs">
                    <span>&#9888;</span>
                    <span>Network stats temporarily unavailable — retrying automatically.</span>
                  </div>
                )}
              </ScrollReveal>
            </div>
          </SectionBand>

          {/* // consensus — fleet health score, status counts, chain tips */}
          <SectionBand index={1}>
            <div className="relative">
              <SectionNumber number={2} />
              <ScrollReveal delay={0}>
                <SectionHeader label="consensus" lastUpdated={lastUpdated} />
              </ScrollReveal>
              {fleet && (
                <ScrollReveal delay={0.05}>
                  <div className="flex items-center justify-between mb-2">
                    <div />
                    <NetworkFilter value={networkFilter} onChange={setNetworkFilter} />
                  </div>
                </ScrollReveal>
              )}

              {fleet && (
                <ScrollReveal delay={0.1}>
                  <NetworkHealthBanner
                    fleet={{
                      ...fleet,
                      totalNodes: globalFilteredNodes.length,
                      healthyNodes: globalFilteredNodes.filter(n => n.status === 'healthy').length,
                      syncingNodes: globalFilteredNodes.filter(n => n.status === 'syncing').length,
                      offlineNodes: globalFilteredNodes.filter(n => n.status === 'offline').length,
                      degradedNodes: globalFilteredNodes.filter(n => n.status === 'degraded').length,
                    }}
                    lastUpdated={lastUpdated}
                  />
                </ScrollReveal>
              )}
            </div>
          </SectionBand>

          {/* // sync status — client/OS distribution, fleet storage, per-network sync */}
          <SectionBand index={2}>
            <div className="relative">
              <SectionNumber number={3} />
              <ScrollReveal delay={0}>
                <SectionHeader label="sync status" lastUpdated={lastUpdated} />
              </ScrollReveal>
          {/* Client Distribution + OS Distribution + Fleet Storage + Fleet by Network */}
          {globalFilteredNodes.length > 0 && (
            <ScrollReveal delay={0.1}>
            <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
              {/* Client Distribution with 3D styling */}
              <div className="card-raised [perspective:1000px] hover:[transform:translateY(-2px)_rotateX(2deg)] transition-all duration-300">
                <h3 className="text-base font-medium text-[var(--text-primary)] mb-4 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[var(--accent-blue)]" />
                  Client Distribution
                </h3>
                <ClientDistributionChart 
                  data={clientDistribution} 
                  total={globalFilteredNodes.length}
                  variant="3d-donut"
                />
              </div>

              {/* OS Distribution with 3D styling */}
              <div className="card-raised [perspective:1000px] hover:[transform:translateY(-2px)_rotateX(2deg)] transition-all duration-300">
                <h3 className="text-base font-medium text-[var(--text-primary)] mb-4 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[var(--warning)]" />
                  OS Distribution
                </h3>
                <ClientDistributionChart 
                  data={osDistribution.map(os => ({ type: os.type, count: os.count, color: os.color, icon: os.icon }))} 
                  total={globalFilteredNodes.length}
                  variant="3d-donut"
                />
              </div>

              {/* Fleet Storage — // storage (#96): avg disk usage across the fleet */}
              <div className="card-raised">
                <h3 className="text-base font-medium text-[var(--text-primary)] mb-4 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[var(--purple)]" />
                  Fleet Storage
                </h3>
                <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)]">
                  {storageStats.avg.toFixed(1)}%
                </div>
                <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-3">
                  Avg disk used
                </p>
                <div className="w-full h-1.5 bg-[var(--border-subtle)] rounded-full overflow-hidden mb-3">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${Math.min(100, storageStats.avg)}%`,
                      backgroundColor: storageStats.avg >= 85 ? 'var(--critical)' : storageStats.avg >= 70 ? 'var(--warning)' : 'var(--success)',
                    }}
                  />
                </div>
                <div className="space-y-1 text-xs text-[var(--text-tertiary)]">
                  <div className="flex justify-between">
                    <span>Nodes ≥ 85%</span>
                    <span className={`font-mono-nums ${storageStats.hot > 0 ? 'text-[var(--critical)]' : 'text-[var(--text-primary)]'}`}>
                      {storageStats.hot}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Max disk</span>
                    <span className="font-mono-nums text-[var(--text-primary)]">{storageStats.max.toFixed(1)}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Reporting</span>
                    <span className="font-mono-nums text-[var(--text-primary)]">{storageStats.count} nodes</span>
                  </div>
                </div>
              </div>

              {/* Fleet by Network with 3D bar chart style */}
              <div className="card-raised lg:col-span-2">
                <h3 className="text-base font-medium text-[var(--text-primary)] mb-4 flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-[var(--success)]" />
                  Fleet by Network
                </h3>
                <div className="grid grid-cols-3 gap-3">
                  {['mainnet', 'apothem', 'devnet'].map(net => {
                    const count = nodes.filter(n => (n as any).network === net || (net === 'mainnet' && !(n as any).network)).length;
                    const isActive = networkFilter === net;
                    const netHeight = net === 'mainnet' ? (fleet?.mainnetHead || 0) : net === 'apothem' ? (fleet?.apothemHead || 0) : 0;
                    const maxCount = Math.max(...['mainnet', 'apothem', 'devnet'].map(n => 
                      nodes.filter(node => (node as any).network === n || (n === 'mainnet' && !(node as any).network)).length
                    )) || 1;
                    const barHeight = count > 0 ? Math.max(20, (count / maxCount) * 60) : 4;
                    return (
                      <div 
                        key={net} 
                        onClick={() => setNetworkFilter(isActive ? 'all' : net)}
                        className={`relative p-4 rounded-xl text-center cursor-pointer transition-all duration-300 [perspective:500px] hover:[transform:translateZ(10px)_rotateX(-5deg)] ${
                          isActive 
                            ? 'bg-gradient-to-b from-[var(--accent-blue)]/20 to-[var(--accent-blue)]/5 border border-[var(--accent-blue)]/40 shadow-[0_8px_24px_rgba(30,144,255,0.2)]' 
                            : 'bg-[var(--bg-hover)] hover:bg-[var(--bg-hover)]/80 border border-transparent hover:shadow-lg'
                        }`}
                      >
                        {/* 3D Bar effect */}
                        <div className="relative h-16 mb-3 flex items-end justify-center">
                          <div 
                            className="w-12 rounded-t-xl transition-all duration-500 relative"
                            style={{ 
                              height: `${barHeight}px`,
                              background: isActive 
                                ? 'linear-gradient(180deg, var(--accent-blue) 0%, var(--accent-blue)40 100%)'
                                : 'linear-gradient(180deg, var(--text-tertiary) 0%, var(--text-tertiary)40 100%)',
                              boxShadow: isActive 
                                ? '0 4px 16px rgba(30,144,255,0.4), inset 0 1px 0 rgba(255,255,255,0.3)'
                                : '0 2px 8px rgba(0,0,0,0.3)',
                            }}
                          >
                            {/* Top highlight */}
                            <div 
                              className="absolute top-0 left-0 right-0 h-1 rounded-t-xl"
                              style={{
                                background: 'linear-gradient(90deg, rgba(255,255,255,0.4) 0%, transparent 50%, rgba(255,255,255,0.2) 100%)'
                              }}
                            />
                          </div>
                        </div>
                        <div className={`text-2xl font-medium font-mono-nums ${isActive ? 'text-[var(--accent-blue)]' : 'text-[var(--text-primary)]'}`}>{count}</div>
                        <div className="text-xs text-[var(--text-tertiary)] capitalize font-medium">{net}</div>
                        {netHeight > 0 && (
                          <div className="text-xs font-mono-nums text-[var(--text-tertiary)] mt-1">
                            #{netHeight.toLocaleString()}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                {/* Per-network sync summary */}
                <div className="mt-4 space-y-3">
                  {['mainnet', 'apothem'].map(net => {
                    const netNodes = globalFilteredNodes.filter(n => (n as any).network === net || (net === 'mainnet' && !(n as any).network));
                    if (netNodes.length === 0) return null;
                    const avgSync = netNodes.reduce((s, n) => s + (n.syncPercent || 0), 0) / netNodes.length;
                    const syncColor = avgSync >= 90 ? 'var(--success)' : avgSync >= 50 ? 'var(--warning)' : 'var(--critical)';
                    return (
                      <div key={net} className="p-3 rounded-xl bg-[var(--bg-hover)]">
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-sm text-[var(--text-primary)] capitalize font-medium">{net}</span>
                          <span className="text-sm font-mono-nums font-medium" style={{ color: syncColor }}>{avgSync.toFixed(1)}%</span>
                        </div>
                        <div className="w-full h-1.5 bg-[var(--border-subtle)] rounded-full overflow-hidden">
                          <div className="h-full rounded-full transition-all" style={{ width: `${Math.min(100, avgSync)}%`, backgroundColor: syncColor }} />
                        </div>
                        <div className="flex justify-between mt-1 text-xs text-[var(--text-tertiary)]">
                          <span>{netNodes.length} node{netNodes.length !== 1 ? 's' : ''}</span>
                          <span>{netNodes.filter(n => n.status === 'healthy').length} healthy</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            </ScrollReveal>
          )}
            </div>
          </SectionBand>

          {/* // live blocks — real-time block feed, terminal-style log (#96) */}
          <SectionBand index={3}>
            <div className="relative">
              <SectionNumber number={4} />
              <ScrollReveal delay={0}>
                <SectionHeader label="live blocks" lastUpdated={lastUpdated} />
              </ScrollReveal>
              <ScrollReveal delay={0.1}>
                <BlockFeed />
              </ScrollReveal>
            </div>
          </SectionBand>

          {/* // server — incidents and fleet nodes */}
          <SectionBand index={4}>
            <div className="relative">
              <SectionNumber number={5} />
              <ScrollReveal delay={0}>
                <SectionHeader label="server" lastUpdated={lastUpdated} />
              </ScrollReveal>

          {incidents.length > 0 && (
            <ScrollReveal delay={0.05}>
              <IncidentsStrip
                incidents={incidents}
                isCollapsed={incidentsCollapsed}
                onToggle={() => setIncidentsCollapsed(!incidentsCollapsed)}
              />
            </ScrollReveal>
          )}

          {/* SkyNet AI Incidents Intelligence Panel */}
          <ScrollReveal delay={0.1}>
            <div className="mb-6">
              <IncidentsPanel refreshInterval={30000} />
            </div>
          </ScrollReveal>

          <ScrollReveal delay={0.15}>
          <div>
            {/* Header Row */}
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 mb-4">
              <div className="flex items-center gap-3">
                <Server className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                <h2 className="text-base font-medium text-[var(--text-primary)]">Nodes</h2>
                <span className="px-2 py-0.5 bg-[var(--bg-hover)] text-[var(--text-tertiary)] rounded-xl text-xs">
                  {filteredNodes.length} of {globalFilteredNodes.length}
                  {networkFilter !== 'all' && ` (${networkFilter})`}
                </span>
                {!showZeroBlockNodes && globalFilteredNodes.some(n => n.blockHeight === 0) && (
                  <span className="px-2 py-0.5 bg-[var(--warning)]/10 text-[var(--warning)] rounded-xl text-xs">
                    {globalFilteredNodes.filter(n => n.blockHeight === 0).length} hidden (0 blocks)
                  </span>
                )}
              </div>
              
              <div className="flex items-center gap-3">
                {/* Search */}
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--text-tertiary)]" />
                  <input
                    type="text"
                    placeholder="Search nodes..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-9 pr-4 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-blue)] w-64"
                  />
                </div>
                
                {/* View Toggle */}
                <div className="flex items-center bg-[var(--bg-hover)] rounded-xl p-1">
                  <button
                    onClick={() => setViewMode('grid')}
                    className={`p-2 rounded-xl transition-colors ${viewMode === 'grid' ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'}`}
                    title="Grid view"
                  >
                    <Grid3X3 className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => setViewMode('table')}
                    className={`p-2 rounded-xl transition-colors ${viewMode === 'table' ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'}`}
                    title="Table view"
                  >
                    <List className="w-4 h-4" />
                  </button>
                </div>
                
                <button
                  onClick={fetchData}
                  className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                  title="Refresh now"
                >
                  <RefreshCw className="w-4 h-4 text-[var(--text-tertiary)]" />
                </button>
              </div>
            </div>

            <FilterBar 
              activeFilter={filter}
              onFilterChange={setFilter}
              counts={filterCounts}
              clientFilter={clientFilter}
              onClientFilterChange={setClientFilter}
              osFilter={osFilter}
              onOsFilterChange={setOsFilter}
              clients={uniqueClients}
              osList={uniqueOS}
              showZeroBlockNodes={showZeroBlockNodes}
              onToggleZeroBlockNodes={() => setShowZeroBlockNodes(!showZeroBlockNodes)}
            />
            
            <BulkActionsBar 
              selectedCount={selectedNodes.size}
              onClearSelection={handleClearSelection}
              onDeleteSelected={() => setShowDeleteConfirm(true)}
            />

            {filteredNodes.length === 0 ? (
              <EmptyState
                icon={<Server className={ICON_EMPTY} />}
                title="No nodes match the selected filter"
                description={
                  filter === 'active'
                    ? 'Try switching to "All" to see all nodes, including offline ones.'
                    : undefined
                }
                action={
                  filter === 'active'
                    ? { label: 'Show all nodes', onClick: () => setFilter('all') }
                    : undefined
                }
              />
            ) : viewMode === 'grid' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {filteredNodes.map((node) => (
                  <NodeCard 
                    key={node.id} 
                    node={node}
                    onClick={() => router.push(`/nodes/${node.id}`)}
                  />
                ))}
              </div>
            ) : (
              <NodeTable
                nodes={filteredNodes}
                onNodeClick={(node) => router.push(`/nodes/${node.id}`)}
                sortField={sortField}
                sortDirection={sortDirection}
                onSort={handleSort}
                selectedNodes={selectedNodes}
                onSelectNode={handleSelectNode}
                onSelectAll={handleSelectAll}
                onDeleteSelected={() => setShowDeleteConfirm(true)}
              />
            )}
          </div>
          </ScrollReveal>
            </div>
          </SectionBand>

      {/* Bulk Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className="bg-[var(--raised)] border border-[var(--border-card-new)] rounded-xl p-6 max-w-md w-full mx-4 shadow-xl">
            <div className="flex items-start gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-red-500/10 flex items-center justify-center text-red-500">
                <AlertTriangle className={ICON_CARD} />
              </div>
              <div className="flex-1">
                <h3 className="text-base font-medium text-[var(--text-primary)] mb-1">
                  Delete {selectedNodes.size} Node{selectedNodes.size !== 1 ? 's' : ''}?
                </h3>
                <p className="text-sm text-[var(--text-secondary)]">
                  This will permanently delete all node data including metrics, peers, incidents, and command history. This action cannot be undone.
                </p>
              </div>
            </div>

            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setShowDeleteConfirm(false)}
                disabled={deleting}
                className="px-4 py-2 text-sm bg-[var(--bg-hover)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleBulkDelete}
                disabled={deleting}
                className="px-4 py-2 text-sm bg-red-500 hover:bg-red-600 text-[var(--text-primary)] rounded-xl transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {deleting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    Deleting...
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    Delete Permanently
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
    </DashboardLayout>
  );
}

export default function Home() {
  return (
    <Suspense fallback={<DashboardPageSkeleton />}>
      <HomeContent />
    </Suspense>
  );
}
