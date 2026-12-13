'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { SkeletonTableRows } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import {
  Pickaxe,
  Users,
  AlertTriangle,
  Coins,
  Shield,
  ArrowUpDown,
  Search,
  Copy,
  ExternalLink,
  ChevronDown,
  ChevronRight,
  Activity,
  ChevronLeft,
  ChevronLast,
  ChevronFirst,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
  ListOrdered
} from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { Term } from '@/components/ui/Glossary';
import PromotionRacePanel from '@/components/PromotionRacePanel';
import SigningGridPanel from '@/components/SigningGrid';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface MasternodeInfo {
  address: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized';
  owner?: string;
  stake?: string;
  stakeRaw?: string;
  voterCount?: number;
  ethstatsName?: string;
  rank?: number;
}

interface MasternodeStats {
  epoch: number;
  round: number;
  blockNumber: number;
  totalActive: number;
  totalStandby: number;
  totalPenalized: number;
  totalStaked: string;
  averageStake: string;
  nakamotoCoefficient: number;
  topValidators: {
    address: string;
    stake: string;
    percentage: string;
  }[];
  staking?: {
    requiredStakeXdc: number;
    estimatedApy: number | null;
    apyEpoch: number | null;
  };
}

// Performance ranking (Issue #106) — per-epoch sealing accountability (#473)
interface SealingEntry {
  address: string;
  xdcAddress: string;
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
  sealRate: number | null;
}

interface SealingData {
  status: 'ok' | 'no_data' | 'unavailable';
  latest: {
    epoch: number;
    masternodes: SealingEntry[];
  } | null;
}

interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

// Penalty radar (Issue #471) — epoch-granularity transitions from chain data
interface PenaltyEvent {
  address: string;
  epoch: number;
  blockNumber: number | null;
  eventType: 'penalized' | 'released';
  detectedAt?: string;
}

interface PenaltyRadarData {
  events: PenaltyEvent[];
  summary: {
    penalizedNow: number;
    penalizedLast24h: number;
    releasedLast24h: number;
    distinctPenalizedLast24h: number;
  };
  chainAvailable: boolean;
  persisted: boolean;
}

function PenaltyEventBadge({ eventType }: { eventType: PenaltyEvent['eventType'] }) {
  const styles = {
    penalized: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
    released: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
  };

  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl border ${styles[eventType]}`}>
      {eventType === 'penalized' ? 'Penalized' : 'Released'}
    </span>
  );
}

function StatusBadge({ status }: { status: 'active' | 'standby' | 'penalized' }) {
  const styles = {
    active: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
    standby: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
    penalized: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
  };
  
  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl border ${styles[status]}`}>
      {status?.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  
  return (
    <button
      onClick={handleCopy}
      className="p-1 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
      title={copied ? 'Copied!' : `Copy ${label || 'address'}`}
    >
      <Copy className={`w-3.5 h-3.5 ${copied ? 'text-[var(--success)]' : 'text-[var(--text-tertiary)]'}`} />
    </button>
  );
}

function truncateAddress(addr: string, start = 6, end = 4): string {
  if (!addr) return '';
  if (addr.length <= start + end + 3) return addr;
  return `${addr.slice(0, start)}...${addr.slice(-end)}`;
}

function parseStake(stake?: string): number {
  return parseFloat(stake?.replace(/,/g, '') || '0');
}

function formatSecondsAgo(seconds: number): string {
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const mins = Math.floor(seconds / 60);
  return `${mins}m ${seconds % 60}s ago`;
}

// Last-updated indicator with pulse dot (Issue #106)
function LastUpdated({ seconds }: { seconds: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
      <span className="relative flex h-2 w-2">
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
        <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]"></span>
      </span>
      Updated {formatSecondsAgo(seconds)}
    </span>
  );
}

// Stake Distribution Bar Chart (SVG)
function StakeDistributionChart({ validators }: { validators: { address: string; stake: string; percentage: string }[] }) {
  const maxStake = Math.max(...validators.map(v => parseFloat(v.stake?.replace(/,/g, '') || '0')));
  
  return (
    <div className="w-full">
      <svg viewBox="0 0 600 200" className="w-full">
        {/* Background grid */}
        {[0, 0.25, 0.5, 0.75, 1].map(t => (
          <line
            key={t}
            x1={50}
            y1={20 + t * 140}
            x2={580}
            y2={20 + t * 140}
            stroke="var(--bg-hover)"
            strokeWidth="1"
          />
        ))}
        
        {/* Bars */}
        {validators.slice(0, 20).map((v, i) => {
          const stake = parseFloat(v.stake?.replace(/,/g, '') || '0');
          const height = (stake / maxStake) * 140;
          const x = 50 + i * 26;
          
          return (
            <g key={v.address}>
              <rect
                x={x}
                y={160 - height}
                width="20"
                height={height}
                fill={i < 10 ? 'var(--accent-blue)' : 'var(--accent-blue)80'}
                rx="2"
              />
              <text
                x={x + 10}
                y={175}
                textAnchor="middle"
                fill="var(--text-tertiary)"
                fontSize="8"
              >
                {i + 1}
              </text>
            </g>
          );
        })}
        
        {/* Y-axis labels */}
        <text x="40" y="25" textAnchor="end" fill="var(--text-tertiary)" fontSize="10">{(maxStake / 1e6).toFixed(1)}M</text>
        <text x="40" y="90" textAnchor="end" fill="var(--text-tertiary)" fontSize="10">{(maxStake / 2 / 1e6).toFixed(1)}M</text>
        <text x="40" y="165" textAnchor="end" fill="var(--text-tertiary)" fontSize="10">0</text>
      </svg>
      <div className="text-center text-xs text-[var(--text-tertiary)] mt-2">Top 20 Validators by Stake</div>
    </div>
  );
}

// Pagination Component
function Pagination({ 
  pagination, 
  onPageChange 
}: { 
  pagination: PaginationInfo; 
  onPageChange: (page: number) => void;
}) {
  const { page, totalPages } = pagination;
  
  const getPageNumbers = () => {
    const pages: (number | string)[] = [];
    const maxVisible = 5;
    
    if (totalPages <= maxVisible) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
      if (page <= 3) {
        for (let i = 1; i <= 4; i++) pages.push(i);
        pages.push('...');
        pages.push(totalPages);
      } else if (page >= totalPages - 2) {
        pages.push(1);
        pages.push('...');
        for (let i = totalPages - 3; i <= totalPages; i++) pages.push(i);
      } else {
        pages.push(1);
        pages.push('...');
        for (let i = page - 1; i <= page + 1; i++) pages.push(i);
        pages.push('...');
        pages.push(totalPages);
      }
    }
    return pages;
  };

  return (
    <div className="flex items-center justify-center gap-2 mt-6">
      <button
        onClick={() => onPageChange(1)}
        disabled={page === 1}
        className="p-2 hover:bg-[var(--bg-hover)] rounded-xl disabled:opacity-30 disabled:cursor-not-allowed"
        title="First page"
      >
        <ChevronFirst className="w-4 h-4" />
      </button>
      <button
        onClick={() => onPageChange(page - 1)}
        disabled={page === 1}
        className="p-2 hover:bg-[var(--bg-hover)] rounded-xl disabled:opacity-30 disabled:cursor-not-allowed"
        title="Previous page"
      >
        <ChevronLeft className="w-4 h-4" />
      </button>
      
      <div className="flex items-center gap-1">
        {getPageNumbers().map((p, i) => (
          p === '...' ? (
            <span key={`ellipsis-${i}`} className="px-2 text-[var(--text-tertiary)]">...</span>
          ) : (
            <button
              key={p}
              onClick={() => onPageChange(p as number)}
              className={`min-w-[36px] h-9 px-3 rounded-xl text-sm font-medium transition-colors ${
                page === p 
                  ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]' 
                  : 'hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]'
              }`}
            >
              {p}
            </button>
          )
        ))}
      </div>
      
      <button
        onClick={() => onPageChange(page + 1)}
        disabled={page === totalPages}
        className="p-2 hover:bg-[var(--bg-hover)] rounded-xl disabled:opacity-30 disabled:cursor-not-allowed"
        title="Next page"
      >
        <ChevronRight className="w-4 h-4" />
      </button>
      <button
        onClick={() => onPageChange(totalPages)}
        disabled={page === totalPages}
        className="p-2 hover:bg-[var(--bg-hover)] rounded-xl disabled:opacity-30 disabled:cursor-not-allowed"
        title="Last page"
      >
        <ChevronLast className="w-4 h-4" />
      </button>
      
      <span className="ml-4 text-sm text-[var(--text-tertiary)]">
        Page {page} of {totalPages}
      </span>
    </div>
  );
}

export default function MasternodesPage() {
  const router = useRouter();
  const [filter, setFilter] = useState<'active' | 'standby' | 'penalized' | 'all'>('active');
  const [stats, setStats] = useState<MasternodeStats | null>(null);
  const [masternodes, setMasternodes] = useState<MasternodeInfo[]>([]);
  const [standbynodes, setStandbynodes] = useState<MasternodeInfo[]>([]);
  const [penalized, setPenalized] = useState<MasternodeInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);
  const [searchTerm, setSearchTerm] = useState('');
  const [sortField, setSortField] = useState<'stake' | 'rank' | 'address'>('rank');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [penalties, setPenalties] = useState<PenaltyRadarData | null>(null);
  const [penaltiesLoading, setPenaltiesLoading] = useState(true);
  const [sealing, setSealing] = useState<SealingData | null>(null);
  const [sealingLoading, setSealingLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState(0);
  
  // Pagination state
  const [pagination, setPagination] = useState<PaginationInfo>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });

  const fetchData = useCallback(async (page = pagination.page, search = searchTerm, statusFilter = filter) => {
    try {
      setLoading(true);
      
      const params = new URLSearchParams({
        page: page.toString(),
        limit: pagination.limit.toString(),
        filter: statusFilter === 'all' ? 'all' : statusFilter,
      });
      
      if (search) {
        params.append('search', search);
      }
      
      const [statsRes, nodesRes] = await Promise.all([
        fetch('/api/v1/masternodes/stats'),
        fetch(`/api/v1/masternodes?${params}`),
      ]);
      
      if (statsRes.ok) {
        const statsData = await statsRes.json();
        if (statsData.success) {
          setStats(statsData.data);
        }
      }
      
      if (nodesRes.ok) {
        const nodesData = await nodesRes.json();
        if (nodesData.success) {
          setMasternodes(nodesData.data.masternodes);
          setStandbynodes(nodesData.data.standbynodes);
          setPenalized(nodesData.data.penalized);
          if (nodesData.data.pagination) {
            setPagination(nodesData.data.pagination);
          }
        }
      }
    } catch (err) {
      console.error('Failed to fetch masternode data:', err);
    } finally {
      setLoading(false);
      setLastUpdated(0);
    }
  }, [pagination.limit]);
  
  // Initial fetch and auto-refresh every 60 seconds
  useEffect(() => {
    fetchData(1, searchTerm, filter);
    const interval = setInterval(() => fetchData(pagination.page, searchTerm, filter), 60000);
    return () => clearInterval(interval);
  }, [fetchData, pagination.page, searchTerm, filter]);

  // Penalty radar feed (Issue #471) — advisory; failures never break the page
  useEffect(() => {
    let cancelled = false;
    const loadPenalties = async () => {
      try {
        const res = await fetch('/api/v1/masternodes/penalties?limit=10');
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json.success) setPenalties(json.data);
      } catch {
        // ignore — radar is best-effort
      } finally {
        if (!cancelled) setPenaltiesLoading(false);
      }
    };
    loadPenalties();
    const interval = setInterval(loadPenalties, 60000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  // Last-updated ticker
  useEffect(() => {
    const id = setInterval(() => setLastUpdated(prev => prev + 1), 1000);
    return () => clearInterval(id);
  }, []);

  // Sealing accountability feed (Issue #106 performance ranking) — epoch
  // granularity, so a slow refresh is fine; failures never break the page.
  useEffect(() => {
    let cancelled = false;
    const loadSealing = async () => {
      try {
        const res = await fetch('/api/v1/consensus/sealing-accountability');
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json.success) setSealing(json.data);
      } catch {
        // ignore — ranking is best-effort
      } finally {
        if (!cancelled) setSealingLoading(false);
      }
    };
    loadSealing();
    const interval = setInterval(loadSealing, 300000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);
  
  const currentNodes = useMemo(() => {
    let nodes: MasternodeInfo[] = [];
    switch (filter) {
      case 'active':
        nodes = masternodes;
        break;
      case 'standby':
        nodes = standbynodes;
        break;
      case 'penalized':
        nodes = penalized;
        break;
      case 'all':
        nodes = [...masternodes, ...standbynodes, ...penalized];
        break;
    }
    
    // Sort
    return [...nodes].sort((a, b) => {
      let comparison = 0;
      switch (sortField) {
        case 'stake':
          const aStake = parseFloat(a.stake?.replace(/,/g, '') || '0');
          const bStake = parseFloat(b.stake?.replace(/,/g, '') || '0');
          comparison = aStake - bStake;
          break;
        case 'rank':
          comparison = (a.rank || 0) - (b.rank || 0);
          break;
        case 'address':
          comparison = a.xdcAddress.localeCompare(b.xdcAddress);
          break;
      }
      return sortDirection === 'asc' ? comparison : -comparison;
    });
  }, [filter, masternodes, standbynodes, penalized, sortField, sortDirection]);

  // Performance ranking (Issue #106) — sorted by uptime (seal rate),
  // tie-broken by blocks produced; penalized nodes rank last.
  const performanceRanking = useMemo(() => {
    const entries = sealing?.latest?.masternodes ?? [];
    const penalizedSet = new Set(penalized.map(p => p.address));
    return [...entries]
      .map(e => ({ ...e, isPenalized: penalizedSet.has(e.address) }))
      .sort((a, b) => {
        if (a.isPenalized !== b.isPenalized) return a.isPenalized ? 1 : -1;
        const aRate = a.sealRate ?? -1;
        const bRate = b.sealRate ?? -1;
        if (aRate !== bRate) return bRate - aRate;
        return b.sealedSlots - a.sealedSlots;
      })
      .slice(0, 10);
  }, [sealing, penalized]);

  // Standby queue (Issue #106) — standby nodes waiting for promotion,
  // ordered by stake with the gap to the current promotion cutoff (the
  // lowest-stake active masternode, first to be displaced).
  const standbyQueue = useMemo(() => {
    const cutoff = masternodes.length > 0
      ? Math.min(...masternodes.map(m => parseStake(m.stake)))
      : 0;
    return [...standbynodes]
      .sort((a, b) => parseStake(b.stake) - parseStake(a.stake))
      .slice(0, 8)
      .map((node, i) => ({
        ...node,
        queuePosition: i + 1,
        gapToPromotion: Math.max(cutoff - parseStake(node.stake), 0),
      }));
  }, [masternodes, standbynodes]);
  
  const handleSort = (field: 'stake' | 'rank' | 'address') => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('desc');
    }
  };
  
  const handleRowClick = (address: string) => {
    setExpandedRow(expandedRow === address ? null : address);
  };
  
  const handleNavigateToDetail = (xdcAddress: string) => {
    router.push(`/masternodes/${xdcAddress}`);
  };

  const handleSearchChange = (value: string) => {
    setSearchTerm(value);
    setPagination(prev => ({ ...prev, page: 1 }));
    // Debounce search
    const timeout = setTimeout(() => {
      fetchData(1, value, filter);
    }, 300);
    return () => clearTimeout(timeout);
  };

  const handleFilterChange = (newFilter: 'active' | 'standby' | 'penalized' | 'all') => {
    setFilter(newFilter);
    setPagination(prev => ({ ...prev, page: 1 }));
    fetchData(1, searchTerm, newFilter);
  };

  const handlePageChange = (newPage: number) => {
    setPagination(prev => ({ ...prev, page: newPage }));
    fetchData(newPage, searchTerm, filter);
    // Scroll to top of table
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleRefresh = () => {
    fetchData(pagination.page, searchTerm, filter);
  };
  
  return (
    <DashboardLayout>
      <div className="space-y-8">
        {/* Header */}
        <div>
          <div className="section-label mb-2">masternodes</div>
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-2xl font-medium text-[var(--text-primary)]">
                <Term name="masternode">Masternodes</Term>
              </h1>
              <p className="text-[var(--text-tertiary)] mt-1">XDC <Term name="validator">Validator</Term> network overview — Live from XDCValidator Contract</p>
            </div>
            <div className="flex items-center gap-4">
              <LastUpdated seconds={lastUpdated} />
              <button
                onClick={handleRefresh}
                disabled={loading}
                className="flex items-center gap-2 px-3 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
              <div className="flex items-center gap-2 text-sm text-[var(--text-tertiary)]">
                <span>Epoch {stats?.epoch || '--'}</span>
                <span className="text-[var(--text-tertiary)]">·</span>
                <span>Block {(stats?.blockNumber || 0).toLocaleString()}</span>
              </div>
            </div>
          </div>
        </div>
        
        {/* Summary Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--success)]">Active</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--success)]">{stats?.totalActive || '--'}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--warning)]">Standby</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--warning)]">{stats?.totalStandby || '--'}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--critical)]">
              <Term name="slashing">Penalized</Term>
            </div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--critical)]">{stats?.totalPenalized || '--'}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Total Staked</div>
            <div className="text-base font-medium font-mono-nums">{stats ? `${parseFloat(stats.totalStaked.replace(/,/g, '')).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '--'}</div>
            <div className="text-xs text-[var(--text-tertiary)]">XDC</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Avg Stake</div>
            <div className="text-base font-medium font-mono-nums">{stats ? `${parseFloat(stats.averageStake.replace(/,/g, '')).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '--'}</div>
            <div className="text-xs text-[var(--text-tertiary)]">XDC</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">
              <Term name="nakamoto">Nakamoto Coeff</Term>
            </div>
            <div className="text-2xl font-medium font-mono-nums">{stats?.nakamotoCoefficient || '--'}</div>
          </div>
        </div>
        
        {/* Main Content */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Masternode Lists */}
          <div className="card-xdc lg:col-span-2">
            {/* Tabs */}
            <div className="flex items-center gap-2 mb-6 border-b border-[var(--border-input)]">
              {(['active', 'standby', 'penalized', 'all'] as const).map(tab => (
                <button
                  key={tab}
                  onClick={() => handleFilterChange(tab)}
                  className={`px-4 py-2 text-sm font-medium transition-colors relative ${
                    filter === tab ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tab?.charAt(0).toUpperCase() + tab.slice(1)}
                  <span className="ml-2 text-xs">
                    {tab === 'active' ? stats?.totalActive : 
                     tab === 'standby' ? stats?.totalStandby : 
                     tab === 'penalized' ? stats?.totalPenalized :
                     (stats?.totalActive || 0) + (stats?.totalStandby || 0) + (stats?.totalPenalized || 0)}
                  </span>
                  {filter === tab && (
                    <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--accent-blue)]" />
                  )}
                </button>
              ))}
            </div>
            
            {/* Search */}
            <div className="relative mb-4">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--text-tertiary)]" />
              <input
                type="text"
                placeholder="Search by address (xdc... or 0x...)..."
                value={searchTerm}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl text-sm focus:outline-none focus:border-[var(--accent-blue)]"
              />
            </div>
            
            {/* Mobile sort control */}
            <div className="md:hidden mb-3">
              <select
                value={`${sortField}-${sortDirection}`}
                onChange={(e) => {
                  const [field, dir] = e.target.value.split('-');
                  setSortField(field as 'stake' | 'rank' | 'address');
                  setSortDirection(dir as 'asc' | 'desc');
                }}
                aria-label="Sort masternodes"
                className="w-full bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
              >
                <option value="rank-asc">Rank (ascending)</option>
                <option value="rank-desc">Rank (descending)</option>
                <option value="stake-desc">Stake (high–low)</option>
                <option value="stake-asc">Stake (low–high)</option>
                <option value="address-asc">Address A–Z</option>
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
              ) : currentNodes.length === 0 ? (
                <EmptyState
                  icon={<Pickaxe className={ICON_EMPTY} />}
                  title="No masternodes found"
                  description={searchTerm ? 'No masternodes match your search. Try a different address fragment.' : 'No masternodes are registered under the current filter.'}
                  action={searchTerm ? { label: 'Clear search', onClick: () => handleSearchChange('') } : undefined}
                />
              ) : (
                currentNodes.map((node) => (
                  <div
                    key={node.address}
                    role="group"
                    aria-label={node.xdcAddress}
                    className="border border-[var(--border-input)] rounded-xl p-4 space-y-2 bg-[var(--bg-hover)]"
                  >
                    {/* Primary identifier */}
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        {node.rank && (
                          <span className="text-xs text-[var(--text-tertiary)] font-mono">#{node.rank}</span>
                        )}
                        <StatusBadge status={node.status} />
                      </div>
                      <span className="font-mono text-sm">{truncateAddress(node.xdcAddress)}</span>
                      <CopyButton text={node.xdcAddress} />
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Stake</span>
                      <span className="font-mono-nums">{node.stake || '0'} XDC</span>
                    </div>
                    {node.owner && (
                      <div className="flex justify-between text-sm">
                        <span className="text-[var(--text-tertiary)]">Owner</span>
                        <div className="flex items-center gap-1">
                          <span className="font-mono text-xs">{truncateAddress(toXdcAddress(node.owner))}</span>
                          <CopyButton text={toXdcAddress(node.owner)} />
                        </div>
                      </div>
                    )}
                    {node.voterCount !== undefined && (
                      <div className="flex justify-between text-sm">
                        <span className="text-[var(--text-tertiary)]">Voters</span>
                        <span className="font-mono-nums">{node.voterCount}</span>
                      </div>
                    )}
                    {/* Action — 44×44px touch target */}
                    <div className="pt-2 border-t border-[var(--border-input)]">
                      <button
                        onClick={() => handleNavigateToDetail(node.xdcAddress)}
                        aria-label={`View details for ${truncateAddress(node.xdcAddress)}`}
                        className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-sm transition-colors"
                      >
                        <ExternalLink className="w-4 h-4 text-[var(--accent-blue)]" />
                        View Details
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop table — hidden below md */}
            <div role="region" aria-label="Masternodes, scroll horizontally" ref={enableTableScroll} className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[800px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)] w-8"></th>
                    <th
                      className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)] cursor-pointer hover:text-[var(--text-primary)]"
                      onClick={() => handleSort('rank')}
                    >
                      <div className="flex items-center gap-1">
                        #
                        <ArrowUpDown className="w-3 h-3" />
                      </div>
                    </th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)]">Address</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)]">Owner</th>
                    <th
                      className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)] cursor-pointer hover:text-[var(--text-primary)]"
                      onClick={() => handleSort('stake')}
                    >
                      <div className="flex items-center gap-1">
                        Stake
                        <ArrowUpDown className="w-3 h-3" />
                      </div>
                    </th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)]">Status</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-tertiary)]">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {showSkeleton ? (
                    <SkeletonTableRows colSpan={7} rows={5} />
                  ) : loading ? null : currentNodes.length === 0 ? (
                    <tr>
                      <td colSpan={7}>
                        <EmptyState
                          icon={<Pickaxe className={ICON_EMPTY} />}
                          title="No masternodes found"
                          description={searchTerm ? 'No masternodes match your search. Try a different address fragment.' : 'No masternodes are registered under the current filter.'}
                          action={searchTerm ? { label: 'Clear search', onClick: () => handleSearchChange('') } : undefined}
                        />
                      </td>
                    </tr>
                  ) : (
                    currentNodes.map((node) => (
                      <>
                        <tr
                          key={node.address}
                          className="hover:bg-[var(--bg-hover)] cursor-pointer"
                          onClick={() => handleRowClick(node.address)}
                        >
                          <td className="py-3 px-3">
                            {expandedRow === node.address ? (
                              <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
                            ) : (
                              <ChevronRight className="w-4 h-4 text-[var(--text-tertiary)]" />
                            )}
                          </td>
                          <td className="py-3 px-3 text-[var(--text-tertiary)]">
                            {node.rank || '-'}
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-sm">{truncateAddress(node.xdcAddress)}</span>
                              <CopyButton text={node.xdcAddress} />
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            {node.owner ? (
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-sm">{truncateAddress(toXdcAddress(node.owner))}</span>
                                <CopyButton text={toXdcAddress(node.owner)} />
                              </div>
                            ) : (
                              <span className="text-[var(--text-tertiary)]">—</span>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            <span className="font-mono-nums">{node.stake || '0'}</span>
                          </td>
                          <td className="py-3 px-3">
                            <StatusBadge status={node.status} />
                          </td>
                          <td className="py-3 px-3">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleNavigateToDetail(node.xdcAddress);
                              }}
                              className="p-1.5 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                              title="View details"
                            >
                              <ExternalLink className="w-4 h-4 text-[var(--accent-blue)]" />
                            </button>
                          </td>
                        </tr>
                        {expandedRow === node.address && (
                          <tr>
                            <td colSpan={7} className="bg-[var(--bg-body)]/50 p-4">
                              <div className="space-y-2">
                                <div className="flex items-center gap-2">
                                  <span className="text-sm text-[var(--text-tertiary)]">Full XDC Address:</span>
                                  <span className="font-mono text-sm">{node.xdcAddress}</span>
                                  <CopyButton text={node.xdcAddress} />
                                </div>
                                {node.owner && (
                                  <div className="flex items-center gap-2">
                                    <span className="text-sm text-[var(--text-tertiary)]">Owner:</span>
                                    <span className="font-mono text-sm">{toXdcAddress(node.owner)}</span>
                                    <CopyButton text={toXdcAddress(node.owner)} />
                                  </div>
                                )}
                                <div className="flex items-center gap-2">
                                  <span className="text-sm text-[var(--text-tertiary)]">Raw Stake:</span>
                                  <span className="font-mono text-sm">{node.stakeRaw || '0'} wei</span>
                                </div>
                                <button
                                  onClick={() => handleNavigateToDetail(node.xdcAddress)}
                                  className="mt-2 text-sm text-[var(--accent-blue)] hover:underline"
                                >
                                  View full details →
                                </button>
                              </div>
                            </td>
                          </tr>
                        )}
                      </>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            
            {/* Pagination */}
            {pagination.totalPages > 1 && (
              <Pagination 
                pagination={pagination} 
                onPageChange={handlePageChange}
              />
            )}
            
            {/* Results summary */}
            <div className="mt-4 text-xs text-[var(--text-tertiary)] text-center">
              Showing {Math.min((pagination.page - 1) * pagination.limit + 1, pagination.total)} - {Math.min(pagination.page * pagination.limit, pagination.total)} of {pagination.total} masternodes
            </div>
          </div>
          
          {/* Decentralization Metrics */}
          <div className="space-y-6">
            {/* Staking Info (Issue #106) */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(245,158,11,0.1)] flex items-center justify-center text-[var(--warning)]">
                  <Coins className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Staking</h2>
                  <p className="text-xs text-[var(--text-tertiary)]">Masternode economics</p>
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm text-[var(--text-tertiary)]">Required Stake</span>
                  <span className="font-mono-nums text-sm">
                    {(stats?.staking?.requiredStakeXdc ?? 10_000_000).toLocaleString()} XDC
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-[var(--text-tertiary)]">Estimated APY</span>
                  <span className="font-mono-nums text-sm text-[var(--success)]">
                    {stats?.staking?.estimatedApy != null ? `${stats.staking.estimatedApy}%` : '--'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-[var(--text-tertiary)]">Total Staked</span>
                  <span className="font-mono-nums text-sm">
                    {stats ? `${parseFloat(stats.totalStaked.replace(/,/g, '')).toLocaleString('en-US', { maximumFractionDigits: 0 })} XDC` : '--'}
                  </span>
                </div>
              </div>

              <p className="text-xs text-[var(--text-tertiary)] mt-3 pt-3 border-t border-[var(--border-input)]">
                {stats?.staking?.apyEpoch != null
                  ? `APY estimated from on-chain epoch ${stats.staking.apyEpoch} rewards, annualized over the required stake.`
                  : 'APY estimate unavailable — chain reward data not reachable.'}
              </p>
            </div>

            {/* Nakamoto Coefficient */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
                  <Shield className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Decentralization</h2>
                  <p className="text-xs text-[var(--text-tertiary)]">Network security metrics</p>
                </div>
              </div>
              
              <div className="text-center mb-4">
                <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">{stats?.nakamotoCoefficient || '--'}</div>
                <div className="text-sm text-[var(--text-tertiary)]">
                  <Term name="nakamoto">Nakamoto Coefficient</Term>
                </div>
                <p className="text-xs text-[var(--text-tertiary)] mt-1">Min validators for 33% control</p>
              </div>
              
              <div className="pt-4 border-t border-[var(--border-input)]">
                <div className="text-sm font-medium mb-3">Top 10 <Term name="validator">Validators</Term></div>
                <div className="space-y-2">
                  {stats?.topValidators.slice(0, 5).map((v, i) => (
                    <div key={v.address} className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-[var(--text-tertiary)] w-4">{i + 1}</span>
                        <span className="font-mono text-sm">{truncateAddress(v.address)}</span>
                      </div>
                      <span className="text-sm text-[var(--success)]">{v.percentage}%</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            
            {/* Stake Distribution Chart */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                  <Activity className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Stake Distribution</h2>
                  <p className="text-xs text-[var(--text-tertiary)]">Top validators by stake</p>
                </div>
              </div>
              
              {stats?.topValidators && <StakeDistributionChart validators={stats.topValidators} />}
            </div>

            {/* Standby Queue (Issue #106) — nodes waiting for promotion */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(245,158,11,0.1)] flex items-center justify-center text-[var(--warning)]">
                  <ListOrdered className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Standby Queue</h2>
                  <p className="text-xs text-[var(--text-tertiary)]">Next candidates for promotion</p>
                </div>
              </div>

              {standbyQueue.length === 0 ? (
                <p className="text-xs text-[var(--text-tertiary)]">No standby nodes waiting for promotion.</p>
              ) : (
                <div className="space-y-2">
                  {standbyQueue.map((node) => (
                    <button
                      key={node.address}
                      onClick={() => handleNavigateToDetail(node.xdcAddress)}
                      className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl hover:bg-[var(--bg-hover)] transition-colors text-left"
                      title={`View ${node.xdcAddress}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs text-[var(--text-tertiary)] font-mono w-6">#{node.queuePosition}</span>
                        <span className="font-mono text-sm truncate">{truncateAddress(node.xdcAddress)}</span>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono-nums text-xs">{node.stake || '0'} XDC</div>
                        <div className="text-xs text-[var(--text-tertiary)]">
                          {node.gapToPromotion > 0
                            ? `${node.gapToPromotion.toLocaleString('en-US', { maximumFractionDigits: 0 })} XDC to cutoff`
                            : 'at cutoff'}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Promotion Race (Issue #472) */}
            <PromotionRacePanel />
          </div>
        </div>

        {/* Signing Grid (Issue #672) — last-N blocks signed/missed per masternode */}
        <SigningGridPanel
          blocks={100}
          title="Signing Grid"
          description="Last 100 blocks signed vs missed per masternode — hover a cell for block details"
        />

        {/* Performance Ranking (Issue #106) — uptime / blocks produced / penalties */}
        <div className="card-xdc">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                <TrendingUp className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Performance Ranking</h2>
                <p className="text-xs text-[var(--text-tertiary)]">
                  Sorted by uptime (seal rate), blocks produced, then penalties
                  {sealing?.latest ? ` — epoch ${sealing.latest.epoch}` : ''}
                </p>
              </div>
            </div>
          </div>

          {sealingLoading ? (
            <table className="w-full">
              <tbody>
                <SkeletonTableRows colSpan={6} rows={5} />
              </tbody>
            </table>
          ) : !sealing?.latest || performanceRanking.length === 0 ? (
            <EmptyState
              icon={<TrendingUp className={ICON_EMPTY} />}
              title="No performance data available"
              description="Sealing accountability has not been computed yet — the backfill job populates it per epoch."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Rank</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Address</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Uptime</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Blocks Produced</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Missed</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {performanceRanking.map((entry, i) => (
                    <tr
                      key={entry.address}
                      className="hover:bg-[var(--bg-hover)] cursor-pointer"
                      onClick={() => handleNavigateToDetail(entry.xdcAddress)}
                    >
                      <td className="py-2.5 px-3 text-[var(--text-tertiary)] font-mono-nums">{i + 1}</td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm">{truncateAddress(entry.xdcAddress)}</span>
                          <CopyButton text={entry.xdcAddress} />
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`font-mono-nums ${
                          entry.sealRate === null ? 'text-[var(--text-tertiary)]' :
                          entry.sealRate >= 99 ? 'text-[var(--success)]' :
                          entry.sealRate >= 90 ? 'text-[var(--warning)]' : 'text-[var(--critical)]'
                        }`}>
                          {entry.sealRate === null ? '—' : `${entry.sealRate}%`}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono-nums">{entry.sealedSlots}</td>
                      <td className="py-2.5 px-3 font-mono-nums">
                        <span className={entry.missedSlots > 0 ? 'text-[var(--critical)]' : 'text-[var(--text-tertiary)]'}>
                          {entry.missedSlots}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusBadge status={entry.isPenalized ? 'penalized' : 'active'} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Penalty Radar (Issue #471) — chain-observed penalty transitions */}
        <div className="card-xdc">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[var(--critical)]/10 flex items-center justify-center text-[var(--critical)]">
                <ShieldAlert className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">
                  <Term name="slashing">Penalty</Term> Radar
                </h2>
                <p className="text-xs text-[var(--text-tertiary)]">XDPoS penalty transitions observed from chain data (epoch granularity)</p>
              </div>
            </div>
            {penalties && (
              <div className="flex items-center gap-2 text-xs">
                <span className="px-2 py-1 rounded-xl border bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20">
                  {penalties.summary.penalizedNow} penalized now
                </span>
                <span className="px-2 py-1 rounded-xl border bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20">
                  +{penalties.summary.penalizedLast24h} / 24h
                </span>
                <span className="px-2 py-1 rounded-xl border bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20">
                  {penalties.summary.releasedLast24h} released / 24h
                </span>
              </div>
            )}
          </div>

          {penaltiesLoading ? (
            <table className="w-full">
              <tbody>
                <SkeletonTableRows colSpan={5} rows={3} />
              </tbody>
            </table>
          ) : !penalties || penalties.events.length === 0 ? (
            <EmptyState
              icon={<ShieldAlert className={ICON_EMPTY} />}
              title="No penalty events recorded"
              description={
                penalties && !penalties.chainAvailable
                  ? 'Chain RPC is currently unavailable — no new transitions can be detected.'
                  : 'No masternode penalty transitions have been observed yet.'
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Address</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Event</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Epoch</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Block</th>
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-tertiary)]">Detected</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {penalties.events.map((event) => (
                    <tr key={`${event.address}-${event.epoch}-${event.eventType}`} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm">{truncateAddress(toXdcAddress(event.address))}</span>
                          <CopyButton text={toXdcAddress(event.address)} />
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <PenaltyEventBadge eventType={event.eventType} />
                      </td>
                      <td className="py-2.5 px-3 font-mono-nums">{event.epoch}</td>
                      <td className="py-2.5 px-3 font-mono-nums">{event.blockNumber?.toLocaleString() ?? '—'}</td>
                      <td className="py-2.5 px-3 text-sm text-[var(--text-tertiary)]">
                        {event.detectedAt ? new Date(event.detectedAt).toLocaleString() : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {penalties && !penalties.persisted && (
            <p className="mt-3 text-xs text-[var(--warning)]">
              Penalty history storage is not initialized — showing live chain data only.
            </p>
          )}
        </div>
      </div>
    </DashboardLayout>
  );
}

// Helper to convert 0x to xdc
function toXdcAddress(address: string): string {
  if (!address) return '';
  if (address.startsWith('0x')) {
    return 'xdc' + address.slice(2);
  }
  return address;
}

// Focus only the overflow container. Arrow keys then scroll the native table.
function enableTableScroll(element: HTMLDivElement | null) {
  if (!element) return;
  const check = () => { element.tabIndex = element.scrollWidth > element.clientWidth ? 0 : -1; };
  const observer = new ResizeObserver(check);
  observer.observe(element);
  if (element.firstElementChild) observer.observe(element.firstElementChild);
  check();
  return () => observer.disconnect();
}
