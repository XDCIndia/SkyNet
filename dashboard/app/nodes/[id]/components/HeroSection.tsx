'use client';

import { useMemo } from 'react';
import { 
  Blocks, 
  Zap, 
  Clock, 
  Globe, 
  CheckCircle2,
  Cpu,
  TrendingUp,
  TrendingDown,
  Minus
} from 'lucide-react';
import { useAnimatedNumber } from '@/lib/animations';
import { formatDurationLong, getSyncColor, formatNumber, formatBytes } from '@/lib/formatters';
import type { NodeDetail, NodeStatus, MetricHistory } from './types';
import { Sparkline } from '@/components/charts/Sparkline';

interface HeroSectionProps {
  node: NodeDetail;
  status: NodeStatus;
  metrics: MetricHistory[];
}

function CircularProgress({ 
  percentage, 
  size = 120, 
  strokeWidth = 8,
  label = 'Sync'
}: { 
  percentage: number; 
  size?: number; 
  strokeWidth?: number;
  label?: string;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (percentage / 100) * circumference;
  const color = getSyncColor(percentage);
  
  return (
    <div
      className="relative"
      style={{ width: size, height: size }}
      role="progressbar"
      aria-valuenow={Math.round(percentage)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label="Sync progress"
    >
      <svg width={size} height={size} className="transform -rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--border-subtle)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{
            transition: 'stroke-dashoffset 0.5s ease-out, stroke 0.3s ease',
            filter: `drop-shadow(0 0 6px ${color}40)`,
          }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-2xl font-medium font-mono-nums" style={{ color }}>
          {percentage.toFixed(1)}%
        </span>
        <span className="text-xs text-[var(--text-secondary)]">{label}</span>
      </div>
    </div>
  );
}

function getClientIcon(clientType?: string): string {
  const type = clientType?.toLowerCase() || '';
  if (type.includes('nethermind')) return '🟣';
  if (type.includes('erigon')) return '🔶';
  if (type.includes('reth')) return '🟢';
  if (type.includes('geth') || type.includes('gp5') || type.includes('xdc')) return '🔷';
  return '🔷';
}

function getClientName(clientType?: string, clientVersion?: string): string {
  const type = clientType?.toLowerCase() || '';
  const ver = clientVersion?.toLowerCase() || '';
  if (type.includes('nethermind')) return 'Nethermind';
  if (type.includes('erigon')) return 'Erigon';
  if (type.includes('reth')) return 'Reth';
  if (type === 'gp5' || type === 'geth-pr5') return 'GP5';
  if (type.includes('geth')) {
    if (ver.includes('v2.6.') || ver.includes('xdc/v2.')) return 'XDC';
    return 'Geth';
  }
  return 'XDC';
}

interface Protocol {
  name: string;
  compatible: boolean; // true=green, false=yellow
  tooltip?: string;
}

const PROTOCOL_MAP: Record<string, Protocol[]> = {
  geth:        [{ name: 'eth/62', compatible: true }, { name: 'eth/63', compatible: true }, { name: 'eth/100', compatible: true }],
  gp5:         [{ name: 'eth/62', compatible: true }, { name: 'eth/63', compatible: true }, { name: 'eth/100', compatible: true }],
  xdc:         [{ name: 'eth/62', compatible: true }, { name: 'eth/63', compatible: true }, { name: 'eth/100', compatible: true }],
  erigon:      [{ name: 'eth/63', compatible: true }, { name: 'eth/68', compatible: false, tooltip: 'not XDC compatible' }],
  nethermind:  [{ name: 'eth/63', compatible: true }, { name: 'eth/100', compatible: true }],
  reth:        [{ name: 'eth/68', compatible: false, tooltip: 'needs proxy' }],
};

function resolveClientKeyForProtocol(clientType?: string): string {
  const t = (clientType || '').toLowerCase();
  if (t.includes('nethermind')) return 'nethermind';
  if (t.includes('erigon'))     return 'erigon';
  if (t.includes('reth'))       return 'reth';
  if (t === 'gp5' || t.includes('gp5') || t.includes('geth-pr5')) return 'gp5';
  return 'geth';
}

function ProtocolBadges({ clientType }: { clientType?: string }) {
  const key = resolveClientKeyForProtocol(clientType);
  const protocols = PROTOCOL_MAP[key] ?? PROTOCOL_MAP['geth'] ?? [];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {protocols.map(p => (
        <span
          key={p.name}
          title={p.tooltip}
          className={[
            'text-xs font-medium px-2 py-0.5 rounded-full border',
            p.compatible
              ? 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20'
              : 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
          ].join(' ')}
        >
          {p.name}{p.tooltip ? ` ⚠` : ''}
        </span>
      ))}
    </div>
  );
}

function getNodeTypeLabel(nodeType?: string, syncMode?: string): string {
  if (!nodeType) return 'Full Node';
  const type = nodeType.toLowerCase();
  if (type.includes('archive')) return 'Archive Node';
  if (type.includes('fast') || syncMode === 'fast') return 'Fast Sync';
  if (type.includes('snap') || syncMode === 'snap') return 'Snap Sync';
  if (type.includes('minimal') || syncMode === 'minimal') return 'Minimal Sync';
  if (type.includes('masternode')) return 'Masternode';
  return 'Full Node';
}

function formatSyncETA(minutes: number): string {
  if (minutes < 60) return `~${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  if (hours < 24) return `~${hours}h ${mins}m`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return `~${days}d ${remainingHours}h`;
}

export default function HeroSection({ node, status, metrics }: HeroSectionProps) {
  const displayBlockHeight = useAnimatedNumber(status.blockHeight || 0, 1500);
  const displayPeers = useAnimatedNumber(status.peerCount || 0, 1000);
  
  const syncColor = getSyncColor(status.syncPercent || 0);
  
  // Calculate sync stats
  const blockHistory = useMemo(() => {
    return metrics.slice(-30).map(m => m.block_height).filter(Boolean);
  }, [metrics]);
  
  const showSparkline = blockHistory.length >= 2;
  
  // Calculate blocks per minute from history
  const blocksPerMinute = useMemo(() => {
    if (metrics.length < 2) return 0;
    const recent = metrics.slice(-10);
    if (recent.length < 2) return 0;
    const first = recent[0]!;
    const last = recent[recent.length - 1]!;
    const blockDiff = last.block_height - first.block_height;
    const timeDiff = (new Date(last.timestamp).getTime() - new Date(first.timestamp).getTime()) / 1000 / 60;
    return timeDiff > 0 ? Math.round(blockDiff / timeDiff) : 0;
  }, [metrics]);
  
  // Calculate ETA
  const estimatedMinutes = useMemo(() => {
    if (!status.isSyncing || blocksPerMinute <= 0) return 0;
    const remaining = (status.networkHeight || status.highestBlock || 0) - (status.blockHeight || 0);
    return remaining / blocksPerMinute;
  }, [status.isSyncing, blocksPerMinute, status.networkHeight, status.highestBlock, status.blockHeight]);
  
  const showETA = status.isSyncing && estimatedMinutes > 0;
  
  // Calculate block increase
  const blockIncrease = useMemo(() => {
    if (metrics.length < 2) return 0;
    const recent = metrics.slice(-5);
    if (recent.length < 2) return 0;
    return recent[recent.length - 1]!.block_height - recent[0]!.block_height;
  }, [metrics]);
  
  // Get trend
  const getTrend = () => {
    if (metrics.length < 2) return null;
    const prev = metrics[metrics.length - 2]?.block_height || 0;
    const curr = status.blockHeight || 0;
    if (curr > prev) return 'up';
    if (curr < prev) return 'down';
    return 'same';
  };
  
  const trend = getTrend();

  return (
    <div className="card-hero">
      {/* Client Type & Node Type Badges */}
      <div className="mb-4 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--accent-blue-glow)] border border-[var(--border-blue-glow)]">
            <span className="text-base">{getClientIcon(status.clientType || node.client_type)}</span>
            <span className="text-sm font-medium text-[var(--accent-blue)]">{getClientName(status.clientType || node.client_type, status.clientVersion || node.client_version)}</span>
          </div>
          <div className="px-4 py-2 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)]">
            <span className="text-sm font-medium text-[var(--text-secondary)]">
              {getNodeTypeLabel(status.nodeType || node.node_type, status.syncMode || node.sync_mode)}
            </span>
          </div>
          {!status.isSyncing ? (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--success)]/10 border border-[var(--success)]/20">
              <CheckCircle2 className="w-4 h-4 text-[var(--success)]" />
              <span className="text-xs font-medium text-[var(--success)]">Synced</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--warning)]/10 border border-[var(--warning)]/20">
              <Zap className="w-4 h-4 text-[var(--warning)] animate-pulse" />
              <span className="text-xs font-medium text-[var(--warning)]">Syncing</span>
            </div>
          )}
          {/* Health Score Badge */}
          {(() => {
            const score = status.healthScore ?? 0;
            const healthColor = score >= 80 ? 'var(--success)' : score >= 50 ? 'var(--warning)' : 'var(--critical)';
            const healthLabel = score >= 80 ? 'Healthy' : score >= 50 ? 'Fair' : 'Poor';
            return (
              <div
                title={`Health Score: ${score}/100 — ${healthLabel}`}
                className="flex items-center gap-2 px-3 py-1.5 rounded-full border"
                style={{
                  backgroundColor: `${healthColor}18`,
                  borderColor: `${healthColor}35`,
                }}
              >
                <div
                  className="w-5 h-5 rounded-full flex items-center justify-center text-xs font-medium"
                  style={{ backgroundColor: healthColor, color: '#fff' }}
                >
                  {score}
                </div>
                <span className="text-xs font-medium" style={{ color: healthColor }}>
                  Health
                </span>
              </div>
            );
          })()}
        </div>
        {/* P2P Protocol Badges */}
        <ProtocolBadges clientType={status.clientType || node.client_type} />
      </div>
      
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">
        {/* Left: Block Height */}
        <div className="lg:col-span-5 flex flex-col justify-center">
          <div className="section-header mb-2">
            <span>Current Block Height</span>
            {status.networkHeight > 0 && status.blockHeight < status.networkHeight && (
              <span className="text-xs font-normal text-[var(--text-tertiary)] ml-2">{'/ '}{formatNumber(status.networkHeight)} network</span>
            )}
          </div>
          <div className="flex items-baseline gap-3">
            <div className="text-2xl lg:text-2xl font-medium font-mono-nums text-[var(--text-primary)]">
              {status.blockHeight > 0 ? formatNumber(displayBlockHeight) : '—'}
            </div>
            {trend && (
              <div className={`flex items-center gap-1 text-sm ${
                trend === 'up' ? 'text-[var(--success)]' : 
                trend === 'down' ? 'text-[var(--critical)]' : 'text-[var(--text-tertiary)]'
              }`}>
                {trend === 'up' ? <TrendingUp className="w-5 h-5" /> : 
                 trend === 'down' ? <TrendingDown className="w-5 h-5" /> : 
                 <Minus className="w-5 h-5" />}
              </div>
            )}
          </div>
          
          <div className="flex items-center gap-2 text-sm mb-3">
            <span className="text-[var(--text-tertiary)]">Network:</span>
            <span className="font-mono-nums text-[var(--text-secondary)]">
              {(status.networkHeight ?? 0) > 0 ? formatNumber(status.networkHeight) : '—'}
            </span>
          </div>
          
          {/* Block Increase */}
          {blockIncrease > 0 && (
            <div className="flex items-center gap-3 text-sm mb-1">
              <span className="text-[var(--success)] font-medium">+{blockIncrease} blocks</span>
              <span className="text-[var(--text-tertiary)]">in last {Math.min(metrics.length, 10)} updates</span>
            </div>
          )}
          
          {/* Blocks Per Minute */}
          {blocksPerMinute > 0 && (
            <div className="flex items-center gap-2 text-sm mb-2">
              <span className="text-[var(--accent-blue)] font-medium">~{blocksPerMinute} blocks/min</span>
              <span className="text-[var(--text-tertiary)]">sync speed</span>
            </div>
          )}
          
          {/* Sync ETA */}
          {showETA && (
            <div className="mt-3 px-3 py-2 rounded-xl bg-[var(--accent-blue-glow)] border border-[var(--border-blue-glow)]">
              <div className="text-xs text-[var(--text-tertiary)] mb-1">Estimated time remaining</div>
              <div className="text-base font-medium text-[var(--accent-blue)]">{formatSyncETA(estimatedMinutes)}</div>
              <div className="text-xs text-[var(--text-secondary)] mt-1">
                {status.syncMode === 'archive' ? 'Archive sync — all historical states preserved' :
                 status.syncMode === 'minimal' ? 'Minimal sync — anchored pruned follower' :
                 status.syncMode === 'fast' || status.syncMode === 'snap' ? 'Fast sync — downloading state' :
                 'Full sync — verifying all blocks'}
              </div>
            </div>
          )}
          
          {/* Sparkline - only show with real historical data */}
          {showSparkline && (
            <div className="mt-4">
              <Sparkline data={blockHistory} color={syncColor} width={240} height={50} />
            </div>
          )}
        </div>
        
        {/* Center: Sync Progress */}
        <div className="lg:col-span-3 flex flex-col items-center justify-center">
          <CircularProgress percentage={status.syncPercent || 0} size={140} strokeWidth={10} />
          
          {status.isSyncing && (status.syncPercent || 0) < 99.9 && (
            <div className="mt-3 text-center">
              <span className="text-xs text-[var(--text-tertiary)]">Syncing in progress...</span>
            </div>
          )}
        </div>
        
        {/* Right: Peers + Stats */}
        <div className="lg:col-span-4 grid grid-cols-1 gap-4">
          <div className="flex items-center justify-between p-4 rounded-xl bg-[var(--accent-blue-glow)] border border-[var(--border-blue-glow)]">
            <div>
              <div className="section-header mb-1">Peers Connected</div>
              <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">
                {status.peerCount > 0 ? formatNumber(displayPeers) : '—'}
              </div>
            </div>
            <div className="text-right text-xs">
              <div className="text-[var(--success)]">↓ {status.activePeers || 0}</div>
              <div className="text-[var(--accent-blue)]">↑ {(status.peerCount || 0) - (status.activePeers || 0)}</div>
            </div>
          </div>
          
          <div className="grid grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
              <div className="section-header mb-1">Uptime</div>
              <div className="text-base font-medium text-[var(--text-primary)]">
                {formatDurationLong(status.uptime || 0)}
              </div>
            </div>
            
            <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
              <div className="section-header mb-1">Network</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {/* #826: an unset chainId must never display as "50" —
                    that would misrepresent an unknown chain as mainnet. */}
                {status.chainId ?? '—'}
              </div>
            </div>
          </div>
          
          <div className="grid grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
              <div className="section-header mb-1">RPC Latency</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {status.rpcLatencyMs ? `${status.rpcLatencyMs}ms` : '—'}
              </div>
            </div>
            
            <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
              <div className="section-header mb-1">Gas Price</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {status.gasPrice ? `${(BigInt(status.gasPrice) / BigInt(1e9)).toString()} Gwei` : '—'}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
