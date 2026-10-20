'use client';

import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { useParams, useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { Term } from '@/components/ui/Glossary';
import { 
  Server, 
  AlertTriangle, 
  CheckCircle2, 
  X,
  RefreshCw,
  Activity,
  Clock,
  Globe,
  Terminal,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  Network,
  MapPin,
  Shield,
  Search,
  Download,
  RotateCcw,
  UserPlus,
  Layers,
  Link2,
  Pickaxe,
  Monitor,
  Copy,
  Check,
  AlertCircle,
  ShieldCheck,
  ShieldAlert,
  Info,
  Trash2,
  HardDrive,
  ChevronRight,
  Database,
  Users,
  FileText,
  LayoutDashboard,
} from 'lucide-react';

// Import the new components
import { 
  HeroSection,
  SyncPanel,
  SyncStages,
  ServerStats,
  StoragePanel,
  DatabasePanel,
  TroubleshootPanel,
  PeerMap,
  PeerQuality,
  TxPoolPanel,
  ComparisonPanel,
  RPCMatrix,
  ContainerPanel,
  HostHealthPanel,
  ExecMetricsPanel,
  ConsensusPanel,
  RestartHistory,
  NodeTimeline,
  type NodeDetail,
  type NodeStatus,
  type MetricHistory,
  type Incident,
  type Peer,
  type SentryInfo,
} from './components';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import ClientCveAlert from '@/components/ClientCveAlert';

function StatusIndicator({ status }: { status: 'healthy' | 'degraded' | 'offline' }) {
  const colors = {
    healthy: 'bg-[var(--success)]',
    degraded: 'bg-[var(--warning)]',
    offline: 'bg-[var(--critical)]',
  };
  
  const labels = { healthy: 'Healthy', degraded: 'Degraded', offline: 'Offline' };
  return (
    <>
      <span
        className={`inline-flex w-3 h-3 rounded-full ${colors[status]} ${status !== 'healthy' ? 'animate-pulse' : ''}`}
        aria-hidden="true"
      />
      <span className="sr-only">{labels[status]}</span>
    </>
  );
}

function RoleBadge({ role }: { role: string }) {
  const colors: Record<string, string> = {
    masternode: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
    fullnode: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
    archive: 'bg-[var(--purple)]/10 text-[var(--purple)] border-[var(--purple)]/20',
    rpc: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
  };
  
  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl border ${colors[role] || colors.fullnode}`}>
      {(role || 'fullnode').toUpperCase()}
    </span>
  );
}

// Client Logo Component
function ClientLogo({ clientType, clientVersion, size = 'md' }: { clientType?: string; clientVersion?: string; size?: 'sm' | 'md' | 'lg' }) {
  const sizeClasses = {
    sm: 'w-6 h-6 text-xs',
    md: 'w-8 h-8 text-sm',
    lg: 'w-12 h-12 text-base',
  };
  
  const styles: Record<string, { bg: string; color: string; letter: string }> = {
    XDC:        { bg: 'bg-[var(--accent-blue)]/20', color: 'text-[var(--accent-blue)]',   letter: 'X' },
    Nethermind: { bg: 'bg-purple-500/20', color: 'text-purple-400',  letter: 'N' },
    Erigon:     { bg: 'bg-orange-500/20', color: 'text-orange-400',  letter: 'E' },
    Geth:       { bg: 'bg-[var(--bg-card-hover)]/20',   color: 'text-[var(--text-secondary)]',    letter: 'G' },
    GP5:        { bg: 'bg-sky-500/20',    color: 'text-sky-400',     letter: 'G' },
    Reth:       { bg: 'bg-green-500/20',  color: 'text-green-400',   letter: 'R' },
  };
  
  // Determine display name: v2.6.x geth = XDC
  let displayType = clientType || 'Unknown';
  const ct = (clientType || '').toLowerCase();
  const cv = (clientVersion || '').toLowerCase();
  if (ct.includes('reth')) {
    displayType = 'Reth';
  } else if (ct === 'gp5' || ct === 'geth-pr5') {
    displayType = 'GP5';
  } else if (ct.includes('geth') && (cv.includes('v2.6.') || cv.includes('xdc/v2.'))) {
    displayType = 'XDC';
  } else if (ct.includes('nethermind')) {
    displayType = 'Nethermind';
  } else if (ct.includes('erigon')) {
    displayType = 'Erigon';
  } else if (ct.includes('geth')) {
    displayType = 'Geth';
  }
  
  const style = styles[displayType] || { bg: 'bg-[var(--bg-input)]', color: 'text-[var(--text-muted)]', letter: '?' };
  
  return (
    <div className={`${sizeClasses[size]} ${style.bg} ${style.color} rounded-xl flex items-center justify-center font-medium border border-[var(--border-input)]`}>
      {style.letter}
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
      {(severity || 'info').toUpperCase()}
    </span>
  );
}

function formatTimeAgo(timestamp: string): string {
  const diff = Date.now() - new Date(timestamp).getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  
  if (hours > 0) return `${hours}h ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return `${seconds}s ago`;
}

// Copy to clipboard hook
function useCopyToClipboard() {
  const [copied, setCopied] = useState(false);
  
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return true;
    } catch {
      return false;
    }
  };
  
  return { copied, copy };
}

// Security Score Gauge
function SecurityGauge({ score = 0 }: { score?: number }) {
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (score / 100) * circumference;
  
  const getColor = () => {
    if (score >= 90) return 'var(--success)';
    if (score >= 70) return 'var(--accent-blue)';
    if (score >= 50) return 'var(--warning)';
    return 'var(--critical)';
  };
  
  const getLabel = () => {
    if (score >= 90) return 'Excellent';
    if (score >= 70) return 'Good';
    if (score >= 50) return 'Fair';
    return 'Poor';
  };
  
  const color = getColor();
  
  return (
    <div className="flex flex-col items-center">
      <div className="relative">
        <svg width="90" height="90" className="transform -rotate-90">
          <circle cx="45" cy="45" r={radius} fill="none" stroke="var(--border-input)" strokeWidth="10" />
          <circle
            cx="45" cy="45" r={radius} fill="none" stroke={color} strokeWidth="10"
            strokeLinecap="round" strokeDasharray={circumference} strokeDashoffset={strokeDashoffset}
            style={{ transition: 'stroke-dashoffset 0.5s ease' }}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-2xl font-medium font-mono-nums" style={{ color }}>{score}</span>
          <span className="text-xs text-[var(--text-muted)] uppercase">Score</span>
        </div>
      </div>
      <span className="text-sm font-medium mt-2" style={{ color }}>{getLabel()}</span>
    </div>
  );
}

// Security Suggestions Component
function SecuritySuggestions({ issues }: { issues?: string | string[] | null }) {
  // Accept legacy CSV string OR JSONB array (the DB column is jsonb after
  // migration 014). Crash trap: calling .split on an array threw
  // "TypeError: t.split is not a function" and triggered the page-level
  // error boundary.
  const issueList: string[] = Array.isArray(issues)
    ? issues.filter(Boolean)
    : typeof issues === 'string' && issues.length > 0
      ? issues.split(',').filter(Boolean)
      : [];

  if (issueList.length === 0) {
    return (
      <div className="flex items-center gap-2 text-[var(--success)]">
        <ShieldCheck className="w-5 h-5" />
        <span>All security checks passed</span>
      </div>
    );
  }
  
  const issueMap: Record<string, { icon: ReactNode; text: ReactNode }> = {
    ssh_default_port: { icon: <AlertCircle className="w-4 h-4 text-[var(--warning)]" />, text: 'SSH running on default port 22 — Change to non-standard port' },
    root_login_enabled: { icon: <AlertCircle className="w-4 h-4 text-[var(--warning)]" />, text: 'Root login via SSH is enabled — Disable in /etc/ssh/sshd_config' },
    no_firewall: { icon: <ShieldAlert className="w-4 h-4 text-[var(--critical)]" />, text: 'No active firewall (UFW) — Install and enable UFW' },
    no_fail2ban: { icon: <ShieldAlert className="w-4 h-4 text-[var(--warning)]" />, text: 'Fail2ban is not running — Install fail2ban to protect against brute force' },
    no_auto_updates: { icon: <Info className="w-4 h-4 text-[var(--warning)]" />, text: 'Unattended upgrades not installed — Enable automatic security updates' },
    rpc_exposed: { icon: <ShieldAlert className="w-4 h-4 text-[var(--critical)]" />, text: <><Term name="rpc">RPC</Term> API exposed to all interfaces (0.0.0.0) — Bind to 127.0.0.1 only</> },
    docker_root: { icon: <Info className="w-4 h-4 text-[var(--warning)]" />, text: 'Docker running as root — Consider rootless Docker mode' },
  };
  
  return (
    <div className="space-y-2">
      {issueList.map((issue) => {
        const mapped = issueMap[issue];
        if (!mapped) return null;
        return (
          <div key={issue} className="flex items-start gap-2 text-sm">
            {mapped.icon}
            <span className="text-[var(--text-primary)]">{mapped.text}</span>
          </div>
        );
      })}
    </div>
  );
}

// Erigon Dual Sentry Monitor Component
function SentryMonitor({ sentries, clientType }: { sentries?: SentryInfo[]; clientType?: string }) {
  if (clientType?.toLowerCase() !== 'erigon' || !sentries || sentries.length === 0) {
    return null;
  }

  const totalPeers = sentries.reduce((sum, s) => sum + s.peers, 0);
  const hasIssues = sentries.some(s => s.peers === 0);

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 rounded-xl bg-orange-500/10 flex items-center justify-center text-orange-400">
          <Layers className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium">Erigon Sentry Monitoring</h2>
          <p className="text-xs text-[var(--text-muted)]">Dual sentry P2P status</p>
        </div>
        {hasIssues && (
          <span className="ml-auto px-2 py-1 bg-[var(--critical)]/10 text-[var(--critical)] text-xs rounded-xl flex items-center gap-1">
            <AlertCircle className="w-3 h-3" />
            Sentry Issue
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {sentries.map((sentry, i) => (
          <div key={i} className={`bg-[var(--bg-hover)] rounded-xl p-4 border ${sentry.peers > 0 ? 'border-[var(--success)]/20' : 'border-[var(--critical)]/20'}`}>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Network className={`w-4 h-4 ${sentry.peers > 0 ? 'text-[var(--success)]' : 'text-[var(--critical)]'}`} />
                <span className="text-sm font-medium">Sentry {i + 1}</span>
              </div>
              <>
                <span className={`w-2.5 h-2.5 rounded-full ${sentry.peers > 0 ? 'bg-[var(--success)]' : 'bg-[var(--critical)] animate-pulse'}`} aria-hidden="true" />
                <span className="sr-only">{sentry.peers > 0 ? 'Connected' : 'Disconnected'}</span>
              </>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-muted)]">Port</span>
                <span className="font-mono">{sentry.port}</span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-muted)]">Protocol</span>
                <span className={`font-mono px-2 py-0.5 rounded-xl text-xs ${sentry.protocol.includes('68') ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]' : 'bg-[var(--purple)]/10 text-[var(--purple)]'}`}>
                  {sentry.protocol}
                </span>
              </div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-muted)]">Peers</span>
                <span className={`font-mono font-medium ${sentry.peers > 0 ? 'text-[var(--success)]' : 'text-[var(--critical)]'}`}>
                  {sentry.peers}
                </span>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="mt-4 pt-4 border-t border-[var(--border-input)]">
        <div className="flex items-center justify-between">
          <div className="text-sm text-[var(--text-muted)]">Total P2P Peers</div>
          <div className="text-base font-medium font-mono-nums">{totalPeers}</div>
        </div>
      </div>
    </div>
  );
}

// Coinbase Display Component
function CoinbaseDisplay({ coinbase }: { coinbase?: string }) {
  const { copied, copy } = useCopyToClipboard();
  
  if (!coinbase || coinbase === '0x0') return <span className="text-[var(--text-muted)]">Not set</span>;
  
  const xdcAddress = coinbase.replace(/^0x/, 'xdc');
  
  return (
    <div className="flex items-center gap-2">
      <code className="text-sm font-mono text-[var(--accent-blue)] bg-[var(--accent-blue)]/10 px-2 py-1 rounded-xl">
        {xdcAddress.slice(0, 20)}...{xdcAddress.slice(-8)}
      </code>
      <button onClick={() => copy(xdcAddress)} className="p-1.5 hover:bg-[var(--bg-input)] rounded-xl transition-colors" title="Copy full address">
        {copied ? <Check className="w-4 h-4 text-[var(--success)]" /> : <Copy className="w-4 h-4 text-[var(--text-muted)]" />}
      </button>
    </div>
  );
}

// OS Icon Component
function OSIcon({ osType }: { osType?: string }) {
  const getIcon = () => {
    const type = osType?.toLowerCase() || '';
    if (type.includes('linux') || type.includes('ubuntu') || type.includes('debian')) return '🐧';
    if (type.includes('darwin') || type.includes('macos')) return '🍎';
    if (type.includes('windows')) return '🪟';
    return '🖥️';
  };
  return <span className="text-base">{getIcon()}</span>;
}

// Parse client version string - extracts OS and architecture info
function parseClientVersion(version: string) {
  if (!version) return null;
  
  const parts = version.split('/');
  const platform = parts[2] || 'Unknown';
  
  // Parse platform part (e.g., linux-amd64, windows-x64)
  const platformMatch = platform.match(/^(linux|darwin|windows)-(amd64|arm64|x64|x86|386|armv7)$/i);
  const osType = platformMatch ? platformMatch[1] : 'Unknown';
  const osArch = platformMatch ? platformMatch[2] : '';
  
  return {
    client: parts[0] || 'Unknown',
    version: parts[1] || 'Unknown',
    platform,
    osType,
    osArch,
    goVersion: parts[3] || 'Unknown',
  };
}

// Terminal-style panel header (Issue #80)
function TerminalHeader({ nodeName, tab }: { nodeName: string; tab: string }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-t-xl bg-[var(--bg-hover)] border-b border-[var(--border-subtle)]">
      <div className="flex items-center gap-1.5">
        <span className="w-2.5 h-2.5 rounded-full bg-[var(--terminal-red)]" />
        <span className="w-2.5 h-2.5 rounded-full bg-[var(--terminal-yellow)]" />
        <span className="w-2.5 h-2.5 rounded-full bg-[var(--terminal-green)]" />
      </div>
      <span className="ml-2 text-xs font-mono text-[var(--text-tertiary)]">
        {nodeName} — {tab}
      </span>
    </div>
  );
}

// Toast Component
function Toast({ message, type = 'success', onClose }: { message: string; type?: 'success' | 'error'; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 3000);
    return () => clearTimeout(timer);
  }, [onClose]);

  return (
    <div className="fixed bottom-24 right-6 bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl px-4 py-3 shadow-lg z-50 flex items-center gap-3 animate-fade-in">
      {type === 'success' ? <CheckCircle2 className="w-5 h-5 text-[var(--success)]" /> : <AlertTriangle className="w-5 h-5 text-[var(--critical)]" />}
      <span className="text-sm">{message}</span>
      <button onClick={onClose} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"><X className="w-4 h-4" /></button>
    </div>
  );
}

// Metrics History Chart Component
function MetricsChart({ data, series }: { data: MetricHistory[]; series: string[] }) {
  const width = 800;
  const height = 250;
  const padding = { top: 20, right: 30, bottom: 40, left: 60 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;
  
  const getY = (value: number, min: number, max: number) => {
    const range = max - min || 1;
    return padding.top + chartHeight - ((value - min) / range) * chartHeight;
  };

  const getX = (index: number) => padding.left + (index / (data.length - 1 || 1)) * chartWidth;

  const colors: Record<string, string> = {
    block_height: 'var(--accent-blue)',
    peer_count: 'var(--success)',
    cpu_percent: 'var(--warning)',
    memory_percent: 'var(--purple)',
    disk_percent: 'var(--critical)',
    sync_percent: 'var(--pink)',
    rpc_latency_ms: 'var(--warning)',
    // #699: host I/O & bandwidth series
    disk_read_bps: '#38bdf8',
    disk_write_bps: '#fb923c',
    disk_iops: '#f472b6',
    net_rx_bps: '#4ade80',
    net_tx_bps: '#facc15',
  };

  const generatePath = (key: keyof MetricHistory) => {
    const values = data.map(d => d[key] as number);
    const min = Math.min(...values);
    const max = Math.max(...values);
    
    return data.map((d, i) => 
      `${i === 0 ? 'M' : 'L'} ${getX(i)} ${getY(d[key] as number, min, max)}`
    ).join(' ');
  };

  return (
    <div className="w-full overflow-x-auto">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[600px]">
        {/* Grid lines */}
        {[0, 0.25, 0.5, 0.75, 1].map(t => (
          <line key={t} x1={padding.left} y1={padding.top + t * chartHeight} x2={width - padding.right} y2={padding.top + t * chartHeight} stroke="var(--bg-hover)" strokeWidth="1" />
        ))}
        
        {/* Series lines */}
        {series.map(s => (
          <path key={s} d={generatePath(s as keyof MetricHistory)} fill="none" stroke={colors[s]} strokeWidth="2" strokeLinecap="round" />
        ))}
        
        {/* X-axis labels */}
        {data.filter((_, i) => i % 6 === 0).map((d, i) => (
          <text key={i} x={getX(i * 6)} y={height - 10} textAnchor="middle" fill="var(--text-muted)" fontSize="10">
            {new Date(d.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </text>
        ))}
      </svg>
      
      {/* Legend */}
      <div className="flex items-center justify-center gap-6 mt-2 flex-wrap">
        {series.map(s => (
          <div key={s} className="flex items-center gap-2">
            <div className="w-4 h-1 rounded-xl" style={{ backgroundColor: colors[s] }} />
            <span className="text-xs text-[var(--text-muted)]">{s.replace('_', ' ').toUpperCase()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function NodeDetailPage() {
  const params = useParams();
  const router = useRouter();
  const nodeId = params.id as string;
  
  const [node, setNode] = useState<NodeDetail | null>(null);
  const [status, setStatus] = useState<NodeStatus | null>(null);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [metrics, setMetrics] = useState<MetricHistory[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logFilter, setLogFilter] = useState('');
  
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  
  const [expandedLogs, setExpandedLogs] = useState(false);
  const [selectedSeries, setSelectedSeries] = useState<string[]>(['block_height', 'peer_count']);
  const [timeRange, setTimeRange] = useState<number>(24);
  
  // Node removal state
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);
  const [isRemovingNode, setIsRemovingNode] = useState(false);

  // Tab navigation + diagnosis (Issue #99)
  const [activeTab, setActiveTab] = useState<'overview' | 'storage' | 'peers' | 'consensus' | 'logs' | 'security'>('overview');
  const [diagnosis, setDiagnosis] = useState<{ status: 'healthy' | 'warning' | 'critical'; narrative: string; recommendations: string[] } | null>(null);
  const [scoreGrade, setScoreGrade] = useState<string | null>(null);

  // Calculate status from last seen
  const nodeStatus = useMemo(() => {
    if (!status?.lastSeen) return 'offline';
    const diff = Date.now() - new Date(status.lastSeen).getTime();
    if (diff < 2 * 60 * 1000) return 'healthy';
    if (diff < 5 * 60 * 1000) return 'degraded';
    return 'offline';
  }, [status?.lastSeen]);

  // Refs for modal focus management (#282)
  const removeNodeBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  // Track previous nodeStatus for assertive live-region gate (#288)
  const prevNodeStatusRef = useRef<string | null>(null);
  const [statusAlert, setStatusAlert] = useState<string>('');

  // Move focus into modal on open, return it to trigger on close (#282)
  useEffect(() => {
    if (showRemoveConfirm) {
      cancelBtnRef.current?.focus();
    } else {
      removeNodeBtnRef.current?.focus();
    }
  }, [showRemoveConfirm]);

  // Gate assertive status-change announcements to actual transitions (#288)
  useEffect(() => {
    if (prevNodeStatusRef.current !== null && prevNodeStatusRef.current !== nodeStatus) {
      const name = node?.name ?? 'Node';
      if (nodeStatus === 'offline') setStatusAlert(`${name} is now offline`);
      else if (nodeStatus === 'degraded') setStatusAlert(`${name} is now degraded`);
      else setStatusAlert(`${name} is now healthy`);
    }
    prevNodeStatusRef.current = nodeStatus;
  }, [nodeStatus, node?.name]);

  // Fetch all node data. Accepts an AbortSignal so overlapping polls and
  // timeRange changes can't race — stale responses are discarded (#462).
  const fetchData = useCallback(async (signal?: AbortSignal) => {
    if (!nodeId || nodeId === 'undefined') return;

    try {
      setError(null);

      const [statusRes, incidentsRes, peersRes, metricsRes] = await Promise.all([
        fetch(`/api/v1/nodes/${nodeId}/status`, { cache: 'no-store', signal }),
        fetch(`/api/v1/incidents?nodeId=${nodeId}&limit=20`, { cache: 'no-store', signal }).catch(() => null),
        fetch(`/api/v1/nodes/${nodeId}/peers`, { cache: 'no-store', signal }).catch(() => null),
        fetch(`/api/v1/nodes/${nodeId}/metrics/history?hours=${timeRange}`, { cache: 'no-store', signal }),
      ]);

      // A newer fetch (or unmount) superseded this one — drop the result.
      if (signal?.aborted) return;

      if (statusRes.ok) {
        const statusData = await statusRes.json();
        setNode(statusData.node);
        setStatus(statusData.status);
      } else if (statusRes.status === 404) {
        setError('Node not found');
        return;
      }

      if (incidentsRes?.ok) {
        const incidentsData = await incidentsRes.json();
        setIncidents(incidentsData.incidents || []);
      }

      if (peersRes?.ok) {
        const peersData = await peersRes.json();
        setPeers(peersData.peers);
      }

      if (metricsRes.ok) {
        const metricsData = await metricsRes.json();
        setMetrics(metricsData.history);
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
      console.error('Error fetching node data:', err);
      setError('Failed to fetch node data');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [nodeId, timeRange]);

  // Auto-refresh every 10 seconds. Abort in-flight requests on cleanup so a
  // timeRange change or unmount can't be overwritten by a stale response.
  useEffect(() => {
    const controller = new AbortController();
    const load = () => fetchData(controller.signal);
    load();
    const interval = setInterval(load, 10000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [fetchData]);

  // Fetch AI diagnosis and score grade (Issue #99)
  useEffect(() => {
    if (!nodeId || nodeId === 'undefined') return;
    const load = async () => {
      try {
        const [diagRes, scoreRes] = await Promise.all([
          fetch(`/api/v1/nodes/${nodeId}/diagnosis`, { cache: 'no-store' }).catch(() => null),
          fetch(`/api/v1/nodes/${nodeId}/score`, { cache: 'no-store' }).catch(() => null),
        ]);
        if (diagRes?.ok) {
          const d = await diagRes.json();
          if (!d.error) setDiagnosis(d);
        }
        if (scoreRes?.ok) {
          const s = await scoreRes.json();
          if (s.grade) setScoreGrade(s.grade);
        }
      } catch (err) {
        console.error('Error fetching diagnosis/score:', err);
      }
    };
    load();
  }, [nodeId]);

  // Fetch logs
  const fetchLogs = async (lines: number = 100, filter?: string) => {
    if (!nodeId || nodeId === 'undefined') return;

    setLogsLoading(true);
    try {
      const res = await fetch(`/api/v1/nodes/${nodeId}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines, filter }),
      });

      if (res.ok) {
        const data = await res.json();
        setLogs(data.logs);
        setExpandedLogs(true);
      }
    } catch (err) {
      console.error('Error fetching logs:', err);
      setToast({ message: 'Failed to fetch logs', type: 'error' });
    } finally {
      setLogsLoading(false);
    }
  };

  // Quick actions
  const handleRestart = async () => {
    if (!nodeId || nodeId === 'undefined') return;

    try {
      const res = await fetch(`/api/v1/nodes/${nodeId}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'restart', params: {} }),
      });

      if (res.ok) {
        setToast({ message: 'Restart command queued', type: 'success' });
      }
    } catch (err) {
      setToast({ message: 'Failed to queue restart', type: 'error' });
    }
  };

  const handleForceSync = async () => {
    if (!nodeId || nodeId === 'undefined') return;

    try {
      const res = await fetch(`/api/v1/nodes/${nodeId}/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'force_sync', params: {} }),
      });

      if (res.ok) {
        setToast({ message: 'Force sync command queued', type: 'success' });
      }
    } catch (err) {
      setToast({ message: 'Failed to queue force sync', type: 'error' });
    }
  };

  const handleResolveIncident = async (incidentId: number) => {
    try {
      // v1 PATCH requires auth (#513): send the operator admin token.
      const res = await fetchWithAdminAuth('/api/v1/incidents', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: incidentId, status: 'resolved' }),
      });
      
      if (res.ok) {
        setToast({ message: 'Incident resolved', type: 'success' });
        fetchData();
      }
    } catch (err) {
      setToast({ message: 'Failed to resolve incident', type: 'error' });
    }
  };

  // Handle node removal
  const handleRemoveNode = async () => {
    if (!nodeId || nodeId === 'undefined') return;

    setIsRemovingNode(true);
    try {
      // v1 node DELETE requires auth: send the operator admin token (#377).
      // Never hardcode API keys in client code — they ship in the browser bundle.
      const res = await fetchWithAdminAuth(`/api/v1/nodes/${nodeId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (res.ok) {
        setToast({ message: 'Node has been removed successfully', type: 'success' });
        // Redirect to fleet page after short delay
        setTimeout(() => {
          router.push('/fleet');
        }, 1500);
      } else {
        const error = await res.json();
        setToast({ message: `Failed to remove node: ${error.error || 'Unknown error'}`, type: 'error' });
        setShowRemoveConfirm(false);
      }
    } catch (err) {
      console.error('Error removing node:', err);
      if (err instanceof MissingAdminTokenError) {
        setToast({ message: err.message, type: 'error' });
      } else {
        setToast({ message: 'Failed to remove node. Please try again.', type: 'error' });
      }
      setShowRemoveConfirm(false);
    } finally {
      setIsRemovingNode(false);
    }
  };

  // Filter logs
  const filteredLogs = useMemo(() => {
    if (!logFilter) return logs;
    return logs.filter(log => log.toLowerCase().includes(logFilter.toLowerCase()));
  }, [logs, logFilter]);

  // Parse client version
  const parsedVersion = useMemo(() => {
    if (!status?.clientVersion) return null;
    return parseClientVersion(status.clientVersion);
  }, [status?.clientVersion]);

  // Format OS info for display
  const formatOSInfo = () => {
    const os = status?.os || node?.os_info;
    if (!os) return null;
    const parts = [];
    if (os.release) parts.push(os.release);
    if (os.arch) parts.push(os.arch);
    if (os.kernel) parts.push(`Kernel ${os.kernel}`);
    return parts.join(' · ');
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center h-[60vh]">
          <RefreshCw className={`${ICON_EMPTY} animate-spin text-[var(--accent-blue)]`} />
        </div>
      </DashboardLayout>
    );
  }

  if (error) {
    return (
      <DashboardLayout>
        <div className="flex flex-col items-center justify-center h-[60vh]">
          <AlertTriangle className={`${ICON_EMPTY} text-[var(--critical)] mb-4`} />
          <h2 className="text-base font-medium mb-2">{error}</h2>
          <button onClick={() => router.push('/fleet')} className="mt-4 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl hover:bg-[var(--accent-blue)]/90">
            Back to Fleet
          </button>
        </div>
      </DashboardLayout>
    );
  }

  if (!node || !status) {
    return (
      <DashboardLayout>
        <div className="flex flex-col items-center justify-center h-[60vh]">
          <Server className={`${ICON_EMPTY} text-[var(--text-muted)] mb-4`} />
          <h2 className="text-base font-medium">Node not found</h2>
        </div>
      </DashboardLayout>
    );
  }

  const activeIncidents = incidents.filter(i => i.status === 'active');
  const osInfo = formatOSInfo();
  const securityScore = status?.security?.score ?? node?.security_score ?? 0;
  const securityIssues = status?.security?.issues ?? node?.security_issues ?? '';

  return (
    <DashboardLayout>
      {/* Polite live region — announces block height + sync % on each 10 s poll (#288) */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {node && status
          ? `${node.name}: block ${status.blockHeight?.toLocaleString() ?? '—'}, sync ${(status.syncPercent || 0).toFixed(1)}%, ${nodeStatus}`
          : ''}
      </div>

      {/* Assertive live region — fires only on nodeStatus transitions (#288) */}
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
      >
        {statusAlert}
      </div>

      <div className="space-y-6">
        {/* Per-node CVE flag — shown when this node's client build matches the CVE registry (#705) */}
        <ClientCveAlert nodeId={nodeId} />

        {/* Breadcrumb + Section Label (Issue #99) */}
        <div className="space-y-2">
          <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
            <button onClick={() => router.push('/nodes')} className="hover:text-[var(--accent-blue)] transition-colors">Nodes</button>
            <ChevronRight className="w-3 h-3" />
            <span className="text-[var(--text-primary)] truncate max-w-[300px]">{node.name}</span>
          </nav>
          <div className="font-mono text-xs text-[var(--text-tertiary)]" style={{ fontFamily: "'JetBrains Mono', monospace" }}>
            // {node.name}
          </div>
        </div>

        {/* Header */}
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-center gap-4">
            <ClientLogo clientType={status.clientType || node.client_type} clientVersion={status.clientVersion || node.client_version} size="lg" />
            <div>
              <div className="flex items-center gap-3 flex-wrap">
                <h1 className="text-2xl font-medium text-[var(--text-primary)] font-mono">{node.name}</h1>
                <RoleBadge role={node.role} />
                <StatusIndicator status={nodeStatus} />
                {scoreGrade && (
                  <span
                    className="inline-flex items-center justify-center w-7 h-6 rounded-xl text-xs font-mono font-medium border"
                    style={{
                      backgroundColor: scoreGrade === 'A' ? 'rgba(16,185,129,0.15)' : scoreGrade === 'B' ? 'rgba(30,144,255,0.15)' : scoreGrade === 'C' ? 'rgba(245,158,11,0.15)' : 'rgba(239,68,68,0.15)',
                      color: scoreGrade === 'A' ? 'var(--success)' : scoreGrade === 'B' ? 'var(--accent-blue)' : scoreGrade === 'C' ? 'var(--warning)' : 'var(--critical)',
                      borderColor: scoreGrade === 'A' ? 'rgba(16,185,129,0.3)' : scoreGrade === 'B' ? 'rgba(30,144,255,0.3)' : scoreGrade === 'C' ? 'rgba(245,158,11,0.3)' : 'rgba(239,68,68,0.3)',
                    }}
                    title={`Score grade: ${scoreGrade}`}
                  >
                    {scoreGrade}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-4 text-sm text-[var(--text-muted)] mt-1 flex-wrap">
                <span className="flex items-center gap-1"><Globe className="w-3 h-3" />{node.host}</span>
                {node.location && (
                  <span className="flex items-center gap-1"><MapPin className="w-3 h-3" />{node.location.city}, {node.location.country}</span>
                )}
              </div>
            </div>
          </div>
          
          <div className="flex items-center gap-3 flex-wrap">
            <button onClick={() => router.push('/')} className="flex items-center gap-2 px-3 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors">
              <ChevronLeft className="w-4 h-4" />Back
            </button>

            <div className="text-right mr-4">
              <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] mb-1">
                <span className={`w-2 h-2 rounded-full ${nodeStatus === 'healthy' ? 'bg-[var(--success)] animate-pulse' : nodeStatus === 'degraded' ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'}`} />
                <span>Last Heartbeat</span>
              </div>
              <div className={`text-sm font-medium ${nodeStatus === 'healthy' ? 'text-[var(--success)]' : nodeStatus === 'degraded' ? 'text-[var(--warning)]' : 'text-[var(--critical)]'}`}>
                {formatTimeAgo(status.lastSeen)}
              </div>
            </div>
            <button onClick={handleRestart} className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors">
              <RotateCcw className="w-4 h-4" />Restart
            </button>
            <button onClick={handleForceSync} className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-xl text-sm transition-colors">
              <RefreshCw className="w-4 h-4" />Force Sync
            </button>
            <button onClick={() => router.push(`/alerts?createRule=1&node_id=${nodeId}&node_name=${encodeURIComponent(node?.name || '')}`)} className="flex items-center gap-2 px-4 py-2 bg-[var(--warning)]/10 hover:bg-[var(--warning)]/20 text-[var(--warning)] rounded-xl text-sm transition-colors" title="Set up alert for this node">
              <AlertTriangle className="w-4 h-4" />Set Alert
            </button>
            <button onClick={() => setToast({ message: 'Add peers dialog not implemented', type: 'error' })} className="flex items-center gap-2 px-4 py-2 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-xl text-sm transition-colors">
              <UserPlus className="w-4 h-4" /><Term name="peer">Add Peers</Term>
            </button>
            <button
              ref={removeNodeBtnRef}
              onClick={() => setShowRemoveConfirm(true)}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--critical)]/10 hover:bg-[var(--critical)]/20 text-[var(--critical)] rounded-xl text-sm transition-colors"
              title="Remove this node from fleet"
              aria-haspopup="dialog"
            >
              <Trash2 className="w-4 h-4" />Remove
            </button>
          </div>
        </div>

        {/* Diagnosis banner — AI doctor narrative when node has issues (Issue #99) */}
        {diagnosis && diagnosis.status !== 'healthy' && (
          <div className={`rounded-xl border p-4 ${
            diagnosis.status === 'critical'
              ? 'bg-[var(--critical)]/10 border-[var(--critical)]/30 text-[var(--critical)]'
              : 'bg-[var(--warning)]/10 border-[var(--warning)]/30 text-[var(--warning)]'
          }`}>
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 mt-0.5 flex-shrink-0" />
              <div className="space-y-2">
                <p className="text-sm font-medium">{diagnosis.narrative}</p>
                {diagnosis.recommendations.length > 0 && (
                  <ul className="text-xs space-y-1 opacity-90 list-disc list-inside">
                    {diagnosis.recommendations.map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Hero Section - NEW from SkyOne */}
        <HeroSection node={node} status={status} metrics={metrics} />

        {/* Pill tab navigation (Issue #99) */}
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Node detail tabs">
          {[
            { id: 'overview', label: 'Overview', icon: LayoutDashboard },
            { id: 'storage', label: 'Storage & DB', icon: Database },
            { id: 'peers', label: 'Peers', icon: Users },
            { id: 'consensus', label: 'Consensus', icon: Pickaxe },
            { id: 'logs', label: 'Logs', icon: FileText },
            { id: 'security', label: 'Security', icon: Shield },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id as typeof activeTab)}
                className={`flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-colors ${
                  active
                    ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]'
                    : 'bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:bg-[var(--bg-input)]'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Tab content loads only when selected (Issue #99) */}
        {activeTab === 'overview' && (
          <div className="space-y-6 animate-fade-in">
            <TerminalHeader nodeName={node.name} tab="overview" />
        {/* System Information Card with 3D styling */}
        <div className="card-xdc [perspective:1000px]">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
              <Monitor className={`${ICON_CARD} text-[var(--accent-blue)]`} />
            </div>
            <h2 className="text-base font-medium">System Information</h2>
          </div>
          
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {/* Docker Image Card */}
            {(status.dockerImage || node.docker_image) && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--cyan)]/20 transition-all duration-300 md:col-span-2 lg:col-span-1">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-6 h-6 rounded-xl bg-[var(--cyan)]/10 flex items-center justify-center">
                    <span className="text-sm">🐳</span>
                  </div>
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Docker Image</div>
                </div>
                <div className="text-sm font-mono text-[var(--cyan)] bg-[var(--cyan)]/5 px-3 py-2 rounded-xl break-all">
                  {(status.dockerImage || node.docker_image || '').split('/').pop()}
                </div>
              </div>
            )}

            {/* State Scheme Card (PBSS vs HBSS) */}
            {(() => {
              const ct = (status.clientType || node.client_type || '').toLowerCase();
              const stateScheme = node.state_scheme || 'hash';
              const isPBSS = stateScheme === 'path';
              const label = isPBSS ? 'PBSS' : 'HBSS';
              const fullLabel = isPBSS ? 'Path-Based State Scheme' : 'Hash-Based State Scheme';
              const description = isPBSS 
                ? 'Stores state by path — faster pruning, less disk' 
                : ct.includes('erigon') || ct.includes('reth')
                  ? 'Flat KV storage in MDBX — sequential access optimized'
                  : 'Stores state by hash — traditional Merkle Patricia Trie';
              const color = isPBSS ? 'var(--purple)' : 'var(--success)';
              return (
                <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] transition-all duration-300" style={{ borderColor: `${color}20` }}>
                  <div className="flex items-center gap-2 mb-3">
                    <div className="w-6 h-6 rounded-xl flex items-center justify-center" style={{ background: `${color}15` }}>
                      <Layers className="w-3 h-3" style={{ color }} />
                    </div>
                    <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">State Scheme</div>
                  </div>
                  <div className="text-base font-medium font-mono" style={{ color }}>{label}</div>
                  <div className="text-xs text-[var(--text-muted)] mt-1">{fullLabel}</div>
                  <div className="text-xs text-[var(--text-secondary)] mt-0.5">{description}</div>
                </div>
              );
            })()}

            {/* Database Type Card */}
            {(status.clientType || node.client_type) && (() => {
              const ct = (status.clientType || node.client_type || '').toLowerCase();
              const dbType = ct.includes('erigon') ? 'MDBX'
                : ct.includes('nethermind') ? 'RocksDB'
                : ct.includes('reth') ? 'MDBX'
                : ct.includes('geth') || ct.includes('gp5') || ct.includes('xdc') ? 'LevelDB / PebbleDB'
                : null;
              if (!dbType) return null;
              const dbColor = dbType === 'MDBX' ? 'var(--warning)' : dbType === 'RocksDB' ? 'var(--purple)' : 'var(--success)';
              return (
                <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] transition-all duration-300" style={{ borderColor: `${dbColor}20` }}>
                  <div className="flex items-center gap-2 mb-3">
                    <div className="w-6 h-6 rounded-xl flex items-center justify-center" style={{ background: `${dbColor}15` }}>
                      <HardDrive className="w-3 h-3" style={{ color: dbColor }} />
                    </div>
                    <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Database Type</div>
                  </div>
                  <div className="text-base font-medium font-mono" style={{ color: dbColor }}>{dbType}</div>
                </div>
              );
            })()}

            {/* Startup Parameters Card */}
            {node.startup_params && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--warning)]/20 transition-all duration-300 md:col-span-2">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-6 h-6 rounded-xl bg-[var(--warning)]/10 flex items-center justify-center">
                    <Terminal className="w-3 h-3 text-[var(--warning)]" />
                  </div>
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Startup Parameters</div>
                </div>
                <div className="text-xs font-mono text-[var(--text-secondary)] bg-black/20 px-3 py-2 rounded-xl overflow-x-auto whitespace-pre-wrap break-all">
                  {node.startup_params}
                </div>
              </div>
            )}

            {parsedVersion && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--accent-blue)]/20 transition-all duration-300 hover:[transform:translateZ(10px)]">
                <div className="flex items-center gap-2 mb-3">
                  <ClientLogo clientType={parsedVersion.client} size="sm" />
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Client Version</div>
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium text-[var(--text-primary)]">{parsedVersion.client} <span className="text-[var(--accent-blue)]">{parsedVersion.version}</span></div>
                  {parsedVersion.platform !== 'Unknown' && (
                    <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] font-mono">
                      <span className="px-1.5 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">OS</span>
                      {parsedVersion.platform}
                    </div>
                  )}
                  {parsedVersion.goVersion !== 'Unknown' && (
                    <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] font-mono">
                      <span className="px-1.5 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">Runtime</span>
                      {parsedVersion.goVersion}
                    </div>
                  )}
                </div>
              </div>
            )}
            
            <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--success)]/20 transition-all duration-300">
              <div className="flex items-center gap-2 mb-3">
                <div className="w-6 h-6 rounded-xl bg-[var(--success)]/10 flex items-center justify-center">
                  <span className="text-xs">💰</span>
                </div>
                <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">
                  <Term name="coinbase">Coinbase Address</Term>
                </div>
              </div>
              <CoinbaseDisplay coinbase={status.coinbase} />
            </div>
            
            {status.ipv4 && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--accent-blue)]/20 transition-all duration-300">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-6 h-6 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
                    <Globe className="w-3 h-3 text-[var(--accent-blue)]" />
                  </div>
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Public IPv4</div>
                </div>
                <div className="text-sm font-mono text-[var(--accent-blue)] bg-[var(--accent-blue)]/5 px-3 py-1.5 rounded-xl inline-block">
                  {status.ipv4}
                </div>
              </div>
            )}
            
            {/* OS Information Card */}
            {(status?.os || node?.os_info) && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--warning)]/20 transition-all duration-300">
                <div className="flex items-center gap-2 mb-3">
                  <OSIcon osType={status?.os?.type || node?.os_info?.type} />
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Operating System</div>
                </div>
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-2">
                    {(status?.os?.type || node?.os_info?.type) && (
                      <span className="px-2 py-1 bg-[var(--warning)]/10 text-[var(--warning)] rounded-xl text-xs font-medium capitalize">
                        {status?.os?.type || node?.os_info?.type}
                      </span>
                    )}
                    {(status?.os?.arch || node?.os_info?.arch) && (
                      <span className="px-2 py-1 bg-[var(--bg-hover)] text-[var(--text-secondary)] rounded-xl text-xs font-mono">
                        {status?.os?.arch || node?.os_info?.arch}
                      </span>
                    )}
                  </div>
                  {(status?.os?.release || node?.os_info?.release) && (
                    <div className="text-sm text-[var(--text-primary)]">
                      {status?.os?.release || node?.os_info?.release}
                    </div>
                  )}
                  {(status?.os?.kernel || node?.os_info?.kernel) && (
                    <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] font-mono">
                      <span className="px-1.5 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">Kernel</span>
                      {status?.os?.kernel || node?.os_info?.kernel}
                    </div>
                  )}
                </div>
              </div>
            )}
            
            {/* Chain ID */}
            {status.chainId && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--purple)]/20 transition-all duration-300">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-6 h-6 rounded-xl bg-[var(--purple)]/10 flex items-center justify-center">
                    <Link2 className="w-3 h-3 text-[var(--purple)]" />
                  </div>
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Chain ID</div>
                </div>
                <div className="text-base font-mono font-medium text-[var(--purple)]">
                  {status.chainId}
                </div>
              </div>
            )}
            
            {/* Uptime */}
            {status.uptime !== undefined && (
              <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)] hover:border-[var(--success)]/20 transition-all duration-300">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-6 h-6 rounded-xl bg-[var(--success)]/10 flex items-center justify-center">
                    <Clock className="w-3 h-3 text-[var(--success)]" />
                  </div>
                  <div className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Uptime</div>
                </div>
                <div className="text-base font-mono font-medium text-[var(--success)]">
                  {Math.floor(status.uptime / 3600)}h {Math.floor((status.uptime % 3600) / 60)}m
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      )}

      {activeTab === 'storage' && (
        <div className="space-y-6 animate-fade-in">
          <TerminalHeader nodeName={node.name} tab="storage & db" />
          {/* Sync Stage Pipeline */}
          <SyncStages clientType={status.clientType || node.client_type} syncPercent={status.syncPercent} isSyncing={status.isSyncing} />

          {/* Grid: Sync & Server Stats */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <SyncPanel status={status} metrics={metrics} />
            <ServerStats status={status} hasApiKey={node.hasApiKey} />
          </div>

          {/* Container Info Panel (#870) */}
          <ContainerPanel node={node} status={status} />

          {/* Agent host health: saturation, fs, unit, network, hardware (#1170 #1179-#1184) */}
          <ErrorBoundary section="Host health panel">
            <HostHealthPanel nodeId={nodeId} />
          </ErrorBoundary>

          {/* Block-processing performance from client logs (#1174) */}
          <ErrorBoundary section="Exec metrics panel">
            <ExecMetricsPanel nodeId={nodeId} />
          </ErrorBoundary>

          {/* Grid: TxPool & Storage */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <TxPoolPanel status={status} />
            <StoragePanel status={status} metrics={metrics} hasApiKey={node.hasApiKey} />
          </div>

          {/* Database Deep-Dive Panel — boundary contains panel crashes (#160) */}
          <ErrorBoundary section="Database panel">
            <DatabasePanel nodeId={nodeId} dbEngine={status.dbEngine} />
          </ErrorBoundary>
        </div>
      )}

      {activeTab === 'peers' && (
        <div className="space-y-6 animate-fade-in">
          <TerminalHeader nodeName={node.name} tab="peers" />
          {/* Erigon Sentry Monitoring */}
          <SentryMonitor sentries={status.sentries} clientType={status.clientType || node.client_type} />

          {/* Peer Map */}
          {peers.length > 0 && <PeerMap peers={peers} />}

          {/* Peer Quality Panel - Client Diversity & Connection Analysis */}
          <PeerQuality nodeId={node.id} />
        </div>
      )}

      {activeTab === 'consensus' && (
        <div className="space-y-6 animate-fade-in">
          <TerminalHeader nodeName={node.name} tab="consensus" />
          {/* XDPoS Consensus Panel */}
          <ConsensusPanel
            epoch={status.consensus?.epoch}
            epochProgress={status.consensus?.epochProgress}
            v2Active={status.consensus?.v2Active}
            round={status.consensus?.round}
            blockHeight={status.blockHeight}
            chainId={status.consensus?.chainId}
          />
        </div>
      )}

      {activeTab === 'logs' && (
        <div className="space-y-6 animate-fade-in">
          <TerminalHeader nodeName={node.name} tab="logs" />
          {/* Logs Section */}
          <div className="card-xdc">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <Terminal className={`${ICON_CARD} text-[var(--text-muted)]`} />
                <h2 className="text-base font-medium">Node Logs</h2>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => fetchLogs(100)} disabled={logsLoading} className="flex items-center gap-2 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors disabled:opacity-50">
                  {logsLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  Fetch Latest 100
                </button>
                <button onClick={() => setExpandedLogs(!expandedLogs)} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  {expandedLogs ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
                </button>
              </div>
            </div>
            
            {expandedLogs && (
              <>
                <div className="flex gap-2 mb-3">
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--text-muted)]" />
                    <input type="text" placeholder="Filter logs..." value={logFilter} onChange={(e) => setLogFilter(e.target.value)}
                      className="w-full pl-9 pr-4 py-2 bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl text-sm focus:outline-none focus:border-[var(--accent-blue)]" />
                  </div>
                  <button onClick={() => fetchLogs(100, 'error')} className="px-3 py-2 bg-[var(--critical)]/10 text-[var(--critical)] rounded-xl text-sm hover:bg-[var(--critical)]/20">
                    Errors Only
                  </button>
                </div>
                
                <div className="bg-[var(--bg-body)] rounded-xl p-3 font-mono text-xs h-[300px] overflow-y-auto">
                  {logs.length === 0 ? (
                    <div className="text-center text-[var(--text-muted)] py-8">
                      <p>Log streaming requires a log aggregation agent on the node.</p>
                      <p className="mt-2 text-xs">Use <code className="bg-[var(--bg-input)] px-1 rounded-xl">xdc logs -f</code> on the node directly, or configure Loki/ELK for remote log access.</p>
                    </div>
                  ) : (
                    filteredLogs.map((log, i) => (
                      <div key={i} className={`py-0.5 ${log.toLowerCase().includes('error') ? 'text-[var(--critical)]' : log.toLowerCase().includes('warn') ? 'text-[var(--warning)]' : 'text-[var(--text-muted)]'}`}>
                        {log}
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {activeTab === 'security' && (
        <div className="space-y-6 animate-fade-in">
          <TerminalHeader nodeName={node.name} tab="security" />
          {/* Security Score Card */}
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-4">
              <Shield className={`${ICON_CARD} text-[var(--accent-blue)]`} />
              <h2 className="text-base font-medium">Security Assessment</h2>
            </div>
            
            {securityScore > 0 ? (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="flex justify-center lg:justify-start">
                  <SecurityGauge score={securityScore} />
                </div>
                <div className="lg:col-span-2">
                  <h3 className="text-sm font-medium text-[var(--text-muted)] mb-3">Recommendations</h3>
                  <SecuritySuggestions issues={securityIssues} />
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center py-8 text-center">
                <Shield className={`${ICON_EMPTY} text-[var(--text-muted)] mb-3`} />
                <p className="text-sm text-[var(--text-muted)]">Security audit not yet performed</p>
                <p className="text-xs text-[var(--text-secondary)] mt-1">Run <code className="bg-[var(--bg-hover)] px-1.5 py-0.5 rounded-xl">xdc security</code> on the node to generate a report</p>
              </div>
            )}
          </div>

          {/* RPC Compatibility Matrix (#872) */}
          <RPCMatrix node={node} status={status} />
        </div>
      )}

      {activeTab === 'overview' && (
        <div className="space-y-6 animate-fade-in">
          {/* Fleet Comparison Panel */}
          <ComparisonPanel currentNodeId={node.id} currentNodeName={node.name} />

          {/* Troubleshoot Panel */}
          <TroubleshootPanel nodeId={nodeId} status={status} />

          {/* Auto-Heal & Restart History (#599) */}
          <RestartHistory nodeId={nodeId} />

          {/* Unified health timeline (#493) — lazy-loaded on expand */}
          <NodeTimeline nodeId={nodeId} />

          {/* Grid: Incidents */}
          <div className="card-xdc">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <Shield className={`${ICON_CARD} text-[var(--critical)]`} />
                <h2 className="text-base font-medium">Incidents</h2>
                {activeIncidents.length > 0 && (
                  <span className="px-2 py-0.5 bg-[var(--critical)]/10 text-[var(--critical)] rounded-xl text-xs">{activeIncidents.length} active</span>
                )}
              </div>
            </div>
            
            <div className="space-y-3 max-h-[300px] overflow-y-auto">
              {incidents.length === 0 ? (
                <div className="text-center py-6 text-[var(--text-muted)]">
                  <CheckCircle2 className={`${ICON_EMPTY} mx-auto mb-2 text-[var(--success)]`} />
                  <p>No incidents recorded</p>
                </div>
              ) : (
                incidents.map((incident) => (
                  <div key={incident.id} className={`p-3 rounded-xl border ${incident.status === 'active' ? 'bg-[var(--critical)]/5 border-[var(--critical)]/20' : 'bg-[var(--bg-hover)] border-[var(--border-subtle)]'}`}>
                    <div className="flex items-start justify-between">
                      <div className="flex items-center gap-2">
                        <SeverityBadge severity={incident.severity} />
                        <span className="text-sm font-medium">{incident.type}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-[var(--text-muted)]">{formatTimeAgo(incident.detected_at)}</span>
                        {incident.status === 'active' && (
                          <button onClick={() => handleResolveIncident(incident.id)} className="px-2 py-1 bg-[var(--success)]/10 text-[var(--success)] rounded-xl text-xs hover:bg-[var(--success)]/20">
                            Resolve
                          </button>
                        )}
                      </div>
                    </div>
                    <p className="text-sm text-[var(--text-primary)] mt-1">{incident.title}</p>
                    {incident.description && <p className="text-xs text-[var(--text-muted)] mt-1">{incident.description}</p>}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Metrics History Chart */}
          <div className="card-xdc">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between mb-4 gap-4">
              <div className="flex items-center gap-3">
                <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                <h2 className="text-base font-medium">Metrics History</h2>
              </div>            
              <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
                <div className="flex gap-1">
                  {[1, 6, 24].map((hours) => (
                    <button key={hours} onClick={() => setTimeRange(hours)}
                      className={`px-3 py-1.5 rounded-xl text-xs transition-colors min-h-[44px] sm:min-h-0 ${timeRange === hours ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'bg-[var(--bg-hover)] text-[var(--text-muted)] hover:bg-[var(--bg-input)]'}`}>
                      {hours}h
                    </button>
                  ))}
                </div>
                
                <div className="flex gap-1 overflow-x-auto pb-1 sm:pb-0 -mx-4 px-4 sm:mx-0 sm:px-0 scrollbar-hide">
                  {['block_height', 'peer_count', 'cpu_percent', 'memory_percent', 'disk_percent', 'sync_percent', 'disk_iops', 'disk_read_bps', 'disk_write_bps', 'net_rx_bps', 'net_tx_bps'].map((series) => (
                    <button key={series} onClick={() => setSelectedSeries(prev => prev.includes(series) ? prev.filter(s => s !== series) : [...prev, series])}
                      className={`px-3 py-1.5 rounded-xl text-xs transition-colors whitespace-nowrap flex-shrink-0 min-h-[44px] sm:min-h-0 ${selectedSeries.includes(series) ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'bg-[var(--bg-hover)] text-[var(--text-muted)]'}`}>
                      {series.replace('_', ' ')}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            
            {metrics.length > 0 ? (
              <MetricsChart data={metrics} series={selectedSeries} />
            ) : (
              <div className="text-center py-8 text-[var(--text-muted)]">No metrics history available</div>
            )}
          </div>
        </div>
      )}
      </div>
      
      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
      
      {/* Confirmation Dialog for Node Removal — #282 */}
      {showRemoveConfirm && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setShowRemoveConfirm(false);
            // Focus trap: cycle Tab/Shift+Tab between cancel and remove buttons
            if (e.key === 'Tab') {
              const focusable = [cancelBtnRef.current, document.getElementById('remove-node-confirm-btn')].filter(Boolean) as HTMLElement[];
              if (focusable.length < 2) return;
              const first = focusable[0]!;
              const last = focusable[focusable.length - 1]!;
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
              }
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="remove-node-title"
            aria-describedby="remove-node-desc"
            className="bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl p-6 max-w-md w-full mx-4 shadow-2xl"
          >
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[var(--critical)]/10 flex items-center justify-center">
                <AlertCircle className={`${ICON_CARD} text-[var(--critical)]`} />
              </div>
              <h3 id="remove-node-title" className="text-base font-medium text-[var(--text-primary)]">Remove Node</h3>
            </div>
            <p id="remove-node-desc" className="text-[var(--text-secondary)] mb-6 leading-relaxed">
              Are you sure you want to remove <strong className="text-[var(--text-primary)]">{node?.name}</strong>?
              This will deactivate the node and revoke its API keys. Historical data will be preserved,
              but the node will no longer appear in the fleet.
            </p>
            <div className="flex justify-end gap-3">
              <button
                ref={cancelBtnRef}
                onClick={() => setShowRemoveConfirm(false)}
                disabled={isRemovingNode}
                className="px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm font-medium transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                id="remove-node-confirm-btn"
                onClick={handleRemoveNode}
                disabled={isRemovingNode}
                className="px-4 py-2 bg-[var(--critical)] hover:bg-[var(--critical)]/90 rounded-xl text-sm font-medium text-[var(--text-primary)] transition-colors disabled:opacity-50 flex items-center gap-2"
              >
                {isRemovingNode && <RefreshCw className="w-4 h-4 animate-spin" />}
                Remove Node
              </button>
            </div>
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}