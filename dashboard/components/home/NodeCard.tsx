'use client';

import React, { useMemo } from 'react';
import {
  Globe,
  Cpu,
  HardDrive,
  Wifi,
  Clock,
  TrendingUp,
  ArrowRight,
  Link2,
  Layers,
  Terminal,
  Pickaxe,
} from 'lucide-react';
import { formatTimeAgo } from '@/lib/formatters';

// ---- shared types ----

export interface NodeShape {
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

// ---- helpers ----

function StatusDot({ status }: { status: string }) {
  const colors = {
    healthy: 'bg-[var(--success)]',
    degraded: 'bg-[var(--warning)]',
    syncing: 'bg-[var(--warning)]',
    offline: 'bg-[var(--critical)]',
  };
  return (
    <span
      className={`inline-flex w-2.5 h-2.5 rounded-full ${colors[status as keyof typeof colors] || colors.offline} ${status !== 'healthy' ? 'animate-pulse' : ''}`}
    />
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
    <span className={`px-2 py-0.5 text-[12px] font-medium rounded border ${colors[role] || colors.fullnode}`}>
      {role?.toUpperCase()}
    </span>
  );
}

function NodeTypeBadge({ nodeType }: { nodeType?: string }) {
  if (!nodeType) return null;
  const styles: Record<string, { bg: string; icon: React.ReactNode }> = {
    masternode: { bg: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20', icon: <Pickaxe className="w-3 h-3" /> },
    standby: { bg: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20', icon: <Clock className="w-3 h-3" /> },
    fullnode: { bg: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20', icon: <Link2 className="w-3 h-3" /> },
  };
  const style = styles[nodeType.toLowerCase()] ?? styles.fullnode ?? { bg: '', icon: null };
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[12px] font-medium rounded border ${style.bg}`}>
      {style.icon}
      {nodeType?.charAt(0).toUpperCase() + nodeType.slice(1)}
    </span>
  );
}

function getClientDisplayName(clientType?: string, clientVersion?: string): string {
  if (!clientType) return 'Unknown';
  const ct = clientType.toLowerCase();
  const version = clientVersion?.toLowerCase() || '';
  if (ct === 'geth' && (version.includes('v2.6.') || version.includes('xdc/v2.'))) return 'XDC';
  return clientType?.charAt(0).toUpperCase() + clientType.slice(1);
}

function ClientTypeBadge({ clientType, clientVersion }: { clientType?: string; clientVersion?: string }) {
  if (!clientType || clientType === 'Unknown') return null;
  const displayName = getClientDisplayName(clientType, clientVersion);
  const ct = clientType.toLowerCase();
  const styles: Record<string, { bg: string; icon: React.ReactNode }> = {
    geth: { bg: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20', icon: <Globe className="w-3 h-3" /> },
    erigon: { bg: 'bg-[var(--purple)]/10 text-[var(--purple)] border-[var(--purple)]/20', icon: <Layers className="w-3 h-3" /> },
    nethermind: { bg: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20', icon: <Terminal className="w-3 h-3" /> },
  };
  const style = styles[ct] || { bg: 'bg-[var(--bg-hover)] text-[var(--text-tertiary)] border-[var(--border-subtle)]', icon: <Terminal className="w-3 h-3" /> };
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[12px] font-medium rounded border ${style.bg}`}>
      {style.icon}
      {displayName}
    </span>
  );
}

function parseOsFromClientVersion(clientVersion?: string): { type: string; arch: string } {
  if (!clientVersion) return { type: '', arch: '' };
  const match = clientVersion.match(/\/(linux|darwin|windows)-(amd64|arm64|x64|x86)/i);
  return match ? { type: (match[1] ?? '').toLowerCase(), arch: (match[2] ?? '').toLowerCase() } : { type: '', arch: '' };
}

function formatOSInfo(os_info?: NodeShape['os_info'], clientVersion?: string): string {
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

function OSIcon({ osType }: { osType?: string }) {
  const type = osType?.toLowerCase() || '';
  if (type.includes('linux') || type.includes('ubuntu')) return '🐧';
  if (type.includes('darwin') || type.includes('macos')) return '🍎';
  if (type.includes('windows')) return '🪟';
  return '🖥️';
}

function SecurityBadge({ score }: { score?: number }) {
  if (score === undefined || score === null) return <span className="text-[var(--text-tertiary)]">—</span>;
  const color = score >= 90 ? 'var(--success)' : score >= 70 ? 'var(--accent-blue)' : score >= 50 ? 'var(--warning)' : 'var(--critical)';
  return (
    <span
      className="inline-flex items-center justify-center w-8 h-5 rounded text-[12px] font-bold font-mono"
      style={{ backgroundColor: `${color}20`, color }}
    >
      {score}
    </span>
  );
}

function ProgressBar({ value, color = 'var(--accent-blue)', height = 6 }: { value: number; color?: string; height?: number }) {
  const clampedValue = Math.max(0, Math.min(100, value));
  return (
    <div className="w-full bg-[var(--bg-hover)] rounded-full overflow-hidden" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-300"
        style={{ width: `${clampedValue}%`, backgroundColor: color }}
      />
    </div>
  );
}

function MiniSparkline({ value, color = 'var(--accent-blue)' }: { value: number; color?: string }) {
  const points = useMemo(() => {
    const seed = value || 1;
    const pts = [];
    for (let i = 0; i < 12; i++) {
      const v = 20 + Math.sin(seed / 1000 + i * 0.8) * 15 + Math.cos(seed / 500 + i * 1.2) * 10;
      pts.push(Math.max(5, Math.min(95, v)));
    }
    pts.push(value > 0 ? 85 : 15);
    return pts;
  }, [value]);

  const pathD = points
    .map((y, i) => {
      const x = (i / (points.length - 1)) * 100;
      const yFlipped = 100 - y;
      return `${i === 0 ? 'M' : 'L'}${x},${yFlipped}`;
    })
    .join(' ');

  return (
    <svg viewBox="0 0 100 100" className="w-full h-[24px]" preserveAspectRatio="none">
      <path
        d={pathD}
        fill="none"
        stroke={color}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        opacity="0.6"
      />
    </svg>
  );
}

// ---- NodeCard ----

export default function NodeCard({ node, onClick }: { node: NodeShape; onClick: () => void }) {
  const statusLabels = {
    healthy: 'Healthy',
    degraded: 'Degraded',
    syncing: 'Syncing',
    offline: 'Offline',
  };

  return (
    <div
      onClick={onClick}
      className="card-xdc cursor-pointer transition-all duration-300 [perspective:1000px] hover:[transform:translateY(-6px)_translateZ(20px)_rotateX(2deg)] hover:shadow-[0_20px_40px_-10px_rgba(0,0,0,0.5),0_10px_20px_-10px_rgba(0,0,0,0.3)] hover:border-[var(--accent-blue)]/30 group"
      style={{ transformStyle: 'preserve-3d' }}
    >
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          <div className="relative">
            <StatusDot status={node.status} />
            <div
              className={`absolute inset-0 rounded-full blur-sm ${
                node.status === 'healthy'
                  ? 'bg-[var(--success)]'
                  : node.status === 'syncing'
                    ? 'bg-[var(--warning)]'
                    : 'bg-[var(--critical)]'
              } opacity-50`}
            />
          </div>
          <div>
            <h3 className="font-semibold text-[var(--text-primary)] text-sm truncate max-w-[140px]">{node.name}</h3>
            <p className="text-xs text-[var(--text-tertiary)] truncate max-w-[140px]">{node.host}</p>
          </div>
        </div>
        <RoleBadge role={node.role} />
      </div>

      {(node.ipv4 || node.host) && (
        <div className="mb-2 flex items-center gap-1.5">
          <Globe className="w-3 h-3 text-[var(--text-tertiary)]" />
          <span className="text-xs font-mono text-[var(--accent-blue)]">{node.ipv4 || node.host}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 mb-2">
        <NodeTypeBadge nodeType={node.node_type} />
        <ClientTypeBadge clientType={node.client_type} clientVersion={node.clientVersion} />
      </div>

      {node.os_info && (
        <div className="text-[12px] text-[var(--text-tertiary)] mb-2 flex items-center gap-1">
          <span>{OSIcon({ osType: node.os_info.type })}</span>
          <span className="truncate">{formatOSInfo(node.os_info, node.clientVersion)}</span>
        </div>
      )}

      {(node.email || node.telegram) && (
        <div className="text-[12px] text-[var(--text-tertiary)] mb-2 flex flex-wrap gap-2">
          {node.email && <span>📧 {node.email}</span>}
          {node.telegram && <span>✈️ {node.telegram}</span>}
        </div>
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-xs text-[var(--text-tertiary)]">Block</span>
          <div className="text-right">
            <span className="text-sm font-mono-nums font-medium">
              {node.blockHeight > 0 ? node.blockHeight.toLocaleString() : '—'}
            </span>
            {node.networkHeight && node.networkHeight > 0 && (
              <span className="text-xs text-[var(--text-tertiary)] ml-1">/ {node.networkHeight.toLocaleString()}</span>
            )}
          </div>
        </div>

        {node.networkHeight && node.networkHeight > 0 && (
          <div className="flex items-center justify-between">
            <span className="text-xs text-[var(--text-tertiary)]">Sync</span>
            <div className="text-right">
              <span
                className={`text-sm font-mono-nums font-medium ${
                  node.syncPercent >= 99.9
                    ? 'text-[var(--success)]'
                    : node.syncPercent >= 95
                      ? 'text-[var(--warning)]'
                      : 'text-[var(--critical)]'
                }`}
              >
                {node.syncPercent.toFixed(2)}%
              </span>
              {node.syncPercent < 100 && (
                <div
                  className={`text-xs mt-0.5 ${
                    node.syncPercent >= 99.9
                      ? 'text-[var(--success)]'
                      : node.syncPercent >= 95
                        ? 'text-[var(--warning)]'
                        : 'text-[var(--critical)]'
                  }`}
                >
                  Behind: {(100 - node.syncPercent).toFixed(2)}%
                </div>
              )}
            </div>
          </div>
        )}

        {node.blockDiff !== undefined && node.blockDiff > 0 && (
          <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-[var(--success)]/10 border border-[var(--success)]/20">
            <TrendingUp className="h-3 w-3 text-[var(--success)]" />
            <span className="text-xs text-[var(--success)] font-medium">
              ↑{node.blockDiff.toLocaleString()} blocks since last update
            </span>
          </div>
        )}

        {node.stallHours && node.stallHours > 0 && (
          <div className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-[var(--warning)]/10 border border-[var(--warning)]/20">
            <Clock className="h-3.5 w-3.5 text-[var(--warning)]" />
            <span className="text-xs text-[var(--warning)] font-medium">
              Stuck {node.stallHours.toFixed(1)}h at #{node.stalledAtBlock?.toLocaleString()}
            </span>
          </div>
        )}

        {node.blockHeight > 0 && (
          <MiniSparkline
            value={node.blockHeight}
            color={node.status === 'healthy' ? 'var(--success)' : node.status === 'syncing' ? 'var(--warning)' : 'var(--critical)'}
          />
        )}

        {node.peakBlock && node.peakBlock > 0 && (
          <div className="flex items-center justify-between">
            <span className="text-xs text-[var(--text-tertiary)]">Peak Block</span>
            <span
              className={`text-xs font-mono-nums ${
                node.peakBlock > node.blockHeight ? 'text-[var(--warning)]' : 'text-[var(--text-secondary)]'
              }`}
            >
              {node.peakBlock.toLocaleString()}
              {node.peakBlock > node.blockHeight && ' ⚠'}
            </span>
          </div>
        )}

        <div className="flex items-center justify-between">
          <span className="text-xs text-[var(--text-tertiary)]">Peers</span>
          <span className="text-sm font-mono-nums">{node.peerCount || 0}</span>
        </div>

        <div className="flex items-center justify-between">
          <span className="text-xs text-[var(--text-tertiary)]">Security</span>
          <SecurityBadge score={node.security_score} />
        </div>

        {(node.cpuPercent !== null || node.memoryPercent !== null || node.diskPercent !== null) && (
          <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
            {node.cpuPercent !== null && (
              <div className="flex items-center gap-2">
                <Cpu className="w-3 h-3 text-[var(--text-tertiary)]" />
                <div className="flex-1">
                  <ProgressBar
                    value={node.cpuPercent}
                    color={node.cpuPercent > 80 ? 'var(--critical)' : node.cpuPercent > 60 ? 'var(--warning)' : 'var(--success)'}
                    height={3}
                  />
                </div>
                <span className="text-[12px] font-mono-nums w-7 text-right">{node.cpuPercent}%</span>
              </div>
            )}
            {node.memoryPercent !== null && (
              <div className="flex items-center gap-2">
                <Wifi className="w-3 h-3 text-[var(--text-tertiary)]" />
                <div className="flex-1">
                  <ProgressBar
                    value={node.memoryPercent}
                    color={node.memoryPercent > 80 ? 'var(--critical)' : node.memoryPercent > 60 ? 'var(--warning)' : 'var(--success)'}
                    height={3}
                  />
                </div>
                <span className="text-[12px] font-mono-nums w-7 text-right">{node.memoryPercent}%</span>
              </div>
            )}
            {node.diskPercent !== null && (
              <div className="flex items-center gap-2">
                <HardDrive className="w-3 h-3 text-[var(--text-tertiary)]" />
                <div className="flex-1">
                  <ProgressBar
                    value={node.diskPercent}
                    color={node.diskPercent > 80 ? 'var(--critical)' : node.diskPercent > 60 ? 'var(--warning)' : 'var(--success)'}
                    height={3}
                  />
                </div>
                <span className="text-[12px] font-mono-nums w-7 text-right">{node.diskPercent}%</span>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-between pt-2 border-t border-[var(--border-subtle)]">
          <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-tertiary)]">
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                node.status === 'healthy'
                  ? 'bg-[var(--success)] animate-pulse'
                  : node.status === 'syncing' || node.status === 'degraded'
                    ? 'bg-[var(--warning)]'
                    : 'bg-[var(--critical)]'
              }`}
            />
            <Clock className="w-3 h-3" />
            <span>Last update</span>
          </div>
          <span
            className={`text-[12px] font-medium ${
              node.status === 'healthy'
                ? 'text-[var(--success)]'
                : node.status === 'syncing' || node.status === 'degraded'
                  ? 'text-[var(--warning)]'
                  : 'text-[var(--critical)]'
            }`}
          >
            {node.lastSeen ? formatTimeAgo(node.lastSeen) : 'Never'}
          </span>
        </div>
      </div>

      <div className="mt-3 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between">
        <span className="text-xs text-[var(--text-tertiary)]">{statusLabels[node.status]}</span>
        <ArrowRight className="w-4 h-4 text-[var(--text-tertiary)] group-hover:text-[var(--accent-blue)] transition-colors" />
      </div>
    </div>
  );
}
