'use client';

import React, { useEffect, useState, useCallback, useRef } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import GasOraclePanel from '@/components/GasOraclePanel';
import MempoolPanel from '@/components/MempoolPanel';
import DivergenceWatchdog from '@/components/DivergenceWatchdog';
import PropagationHeatmap from '@/components/PropagationHeatmap';
import SnapshotFreshnessPanel from '@/components/SnapshotFreshnessPanel';
import ExplorerFreshnessPanel from '@/components/ExplorerFreshnessPanel';
import SelfMonitoringPanel from '@/components/SelfMonitoringPanel';
import { Term } from '@/components/ui/Glossary';
import {
  Activity,
  Clock,
  Zap,
  Server,
  Layers,
  RefreshCw,
  BarChart3,
  Hash,
  Flame,
  Timer,
  Globe,
  TrendingUp,
  Box,
  ArrowUpCircle,
  Users,
  Gauge,
  GitFork
} from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

// Exponential-backoff constants for the network/stats retry loop
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

interface NetworkStats {
  bestBlock: number;
  avgBlockTime: number;
  gasPrice: string;
  gasLimit: number;
  difficulty: string;
  activeNodes: number;
  totalTransactions: number;
  lastBlocks: Array<{
    number: number;
    hash: string;
    txCount: number;
    gasUsed: number;
    gasLimit: number;
    time: string;
    miner: string;
  }>;
  blockTimes: number[];
  txsPerBlock: number[];
  gasPerBlock: number[];
  epoch: {
    number: number;
    round?: number;
    progress: number;
    blocksRemaining: number;
    secondsToNextEpoch: number;
  };
  tps: number;
  pendingTxs: number;
  timestamp: string;
  stale?: boolean;
}

interface NodeInfo {
  id: string;
  name: string;
  host: string;
  ipv4?: string;
  blockHeight: number;
  peerCount: number;
  latency?: number;
  status: string;
  lastSeen: string;
}

// Issue #491 — synthetic RPC probe health per public endpoint
interface RpcEndpointHealth {
  endpointUrl: string;
  region: string;
  available: boolean;
  total: number;
  okCount: number;
  uptimePct: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  lastProbeAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
  lastBlockNumber: number | null;
}

const REFRESH_INTERVAL = 5000;

function formatNumber(num: number): string {
  return num.toLocaleString();
}

function formatTimeRemaining(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins > 60) {
    const hours = Math.floor(mins / 60);
    return `${hours}h ${mins % 60}m`;
  }
  return `${mins}m ${secs}s`;
}

// #104 — `// section_name` labels per the Precision Darkness design system.
// The `// ` prefix is rendered by the .section-label::before rule in globals.css.
function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="section-label mb-3">{children}</p>;
}

function StatCard({
  label,
  value,
  subValue,
  icon: Icon,
  color = 'var(--accent-blue)',
  pulse = false,
  stale = false,
}: {
  label: string;
  value: string | number;
  subValue?: string;
  icon: React.ElementType;
  color?: string;
  pulse?: boolean;
  stale?: boolean;
}) {
  return (
    <div
      className="bg-gradient-to-br from-[var(--bg-card)] to-[var(--bg-deep-alt)] rounded-xl p-5 border border-[var(--border-subtle)] relative overflow-hidden transition-opacity"
      style={{ opacity: stale ? 0.55 : 1 }}
      title={stale ? 'Value may be stale — stats are being retried' : undefined}
    >
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3">
          <div
            className="p-2.5 rounded-xl"
            style={{ backgroundColor: `${color}15` }}
          >
            <Icon className="w-5 h-5" style={{ color: stale ? 'var(--text-secondary)' : color }} />
          </div>
          <div>
            <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider mb-0.5">{label}</p>
            <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{value}</p>
            {subValue && (
              <p className="text-xs text-[var(--text-muted)] mt-0.5">{subValue}</p>
            )}
          </div>
        </div>
        {pulse && !stale && (
          <span className="relative flex h-2.5 w-2.5">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[var(--success)]"></span>
          </span>
        )}
      </div>
    </div>
  );
}

function BlockTimeChart({ data }: { data: number[] }) {
  const maxValue = Math.max(...data, 10);
  const chartHeight = 120;
  const TARGET_SECONDS = 2;
  const targetY = chartHeight - (TARGET_SECONDS / maxValue) * chartHeight;

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Clock className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">Block Time (last 50 blocks)</h3>
      </div>

      <div className="relative h-[140px]">
        <svg viewBox={`0 0 ${data.length * 12 + 20} ${chartHeight + 30}`} className="w-full h-full">
          {[0, 2.5, 5, 7.5, 10].map((val) => (
            <g key={val}>
              <line
                x1="20"
                y1={chartHeight - (val / maxValue) * chartHeight}
                x2={data.length * 12 + 20}
                y2={chartHeight - (val / maxValue) * chartHeight}
                stroke="rgba(255,255,255,0.05)"
                strokeWidth="0.5"
              />
              <text
                x="15"
                y={chartHeight - (val / maxValue) * chartHeight + 3}
                fill="var(--text-muted)"
                fontSize="6"
                textAnchor="end"
              >
                {val}s
              </text>
            </g>
          ))}

          {/* #104 — 2s block-time target line */}
          <line
            x1="20"
            y1={targetY}
            x2={data.length * 12 + 20}
            y2={targetY}
            stroke="var(--accent-blue)"
            strokeWidth="0.75"
            strokeDasharray="4 3"
            opacity={0.7}
          />
          <text
            x={data.length * 12 + 18}
            y={targetY - 2}
            fill="var(--accent-blue)"
            fontSize="6"
            textAnchor="end"
            opacity={0.9}
          >
            2s target
          </text>

          {data.map((time, i) => {
            const height = (time / maxValue) * chartHeight;
            const color = time <= 2.5 ? 'var(--success)' : time <= 5 ? 'var(--warning)' : 'var(--critical)';

            return (
              <rect
                key={i}
                x={25 + i * 12}
                y={chartHeight - height}
                width="8"
                height={height}
                fill={color}
                rx="1"
                opacity={0.8}
              />
            );
          })}
        </svg>
      </div>

      <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mt-2">
        <span>Latest &rarr;</span>
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-xl bg-[var(--success)]"></span> Fast (&lt;2.5s)
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-xl bg-[var(--warning)]"></span> Slow (&gt;2.5s)
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-xl bg-[var(--critical)]"></span> Slow (&gt;5s)
          </span>
        </div>
      </div>
    </div>
  );
}

function TransactionsChart({ data }: { data: number[] }) {
  const maxValue = Math.max(...data, 1);
  const chartHeight = 120;
  
  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">Transactions Per Block</h3>
      </div>
      
      <div className="relative h-[140px]">
        <svg viewBox={`0 0 ${data.length * 12 + 20} ${chartHeight + 30}`} className="w-full h-full">
          {[0, Math.ceil(maxValue / 2), maxValue].map((val, i) => (
            <g key={val}>
              <line
                x1="20"
                y1={chartHeight - (val / maxValue) * chartHeight}
                x2={data.length * 12 + 20}
                y2={chartHeight - (val / maxValue) * chartHeight}
                stroke="rgba(255,255,255,0.05)"
                strokeWidth="0.5"
              />
              <text
                x="15"
                y={chartHeight - (val / maxValue) * chartHeight + 3}
                fill="var(--text-muted)"
                fontSize="6"
                textAnchor="end"
              >
                {val}
              </text>
            </g>
          ))}
          
          {data.map((count, i) => {
            const height = (count / maxValue) * chartHeight;
            
            return (
              <rect
                key={i}
                x={25 + i * 12}
                y={chartHeight - height}
                width="8"
                height={height}
                fill="var(--accent-blue)"
                rx="1"
                opacity={0.8}
              />
            );
          })}
        </svg>
      </div>
      
      <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mt-2">
        <span>Latest &rarr;</span>
        <span>Max: {maxValue} txns</span>
      </div>
    </div>
  );
}

function GasUsageChart({ data, gasLimit }: { data: number[]; gasLimit: number }) {
  const percentages = data.map(g => (g / gasLimit) * 100);
  const maxValue = Math.max(...percentages, 100);
  const chartHeight = 120;
  
  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Flame className={`${ICON_CARD} text-[var(--warning)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">
          <Term name="gas">Gas</Term> Usage (% of limit)
        </h3>
      </div>
      
      <div className="relative h-[140px]">
        <svg viewBox={`0 0 ${data.length * 12 + 20} ${chartHeight + 30}`} className="w-full h-full">
          {[0, 25, 50, 75, 100].map((val) => (
            <g key={val}>
              <line
                x1="20"
                y1={chartHeight - (val / maxValue) * chartHeight}
                x2={data.length * 12 + 20}
                y2={chartHeight - (val / maxValue) * chartHeight}
                stroke="rgba(255,255,255,0.05)"
                strokeWidth="0.5"
              />
              <text
                x="15"
                y={chartHeight - (val / maxValue) * chartHeight + 3}
                fill="var(--text-muted)"
                fontSize="6"
                textAnchor="end"
              >
                {val}%
              </text>
            </g>
          ))}
          
          {percentages.map((pct, i) => {
            const height = (pct / maxValue) * chartHeight;
            const color = pct > 80 ? 'var(--critical)' : pct > 50 ? 'var(--warning)' : 'var(--success)';
            
            return (
              <rect
                key={i}
                x={25 + i * 12}
                y={chartHeight - height}
                width="8"
                height={height}
                fill={color}
                rx="1"
                opacity={0.8}
              />
            );
          })}
        </svg>
      </div>
      
      <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mt-2">
        <span>Latest &rarr;</span>
        <span>Gas Limit: {(gasLimit / 1e6).toFixed(0)}M</span>
      </div>
    </div>
  );
}

function EpochProgress({ epoch }: { epoch: NetworkStats['epoch'] }) {
  const radius = 50;
  const strokeWidth = 8;
  const normalizedRadius = radius - strokeWidth / 2;
  const circumference = normalizedRadius * 2 * Math.PI;
  const strokeDashoffset = circumference - (epoch.progress / 100) * circumference;
  
  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Timer className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">
          <Term name="epoch">Epoch</Term> Progress
        </h3>
      </div>
      
      <div className="flex items-center justify-center">
        <div className="relative">
          <svg width="120" height="120" className="transform -rotate-90">
            <circle
              cx="60"
              cy="60"
              r={normalizedRadius}
              fill="transparent"
              stroke="rgba(255,255,255,0.05)"
              strokeWidth={strokeWidth}
            />
            
            <circle
              cx="60"
              cy="60"
              r={normalizedRadius}
              fill="transparent"
              stroke="var(--accent-blue)"
              strokeWidth={strokeWidth}
              strokeDasharray={`${circumference} ${circumference}`}
              strokeDashoffset={strokeDashoffset}
              strokeLinecap="round"
              className="transition-all duration-500"
            />
          </svg>
          
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{epoch.number}</span>
            <span className="text-xs text-[var(--text-muted)]"><Term name="epoch">Epoch</Term></span>
          </div>
        </div>
      </div>
      
      <div className="mt-4 grid grid-cols-3 gap-3">
        <div className="text-center">
          <p className="text-base font-medium text-[var(--accent-blue)] font-mono-nums">{epoch.progress}%</p>
          <p className="text-xs text-[var(--text-muted)]">Progress</p>
        </div>
        <div className="text-center">
          <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">{epoch.blocksRemaining}</p>
          <p className="text-xs text-[var(--text-muted)]">Blocks Left</p>
        </div>
        <div className="text-center">
          <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
            {epoch.round !== undefined && epoch.round > 0 ? epoch.round : '—'}
          </p>
          <p className="text-xs text-[var(--text-muted)]">Round</p>
        </div>
      </div>      
      
      <div className="mt-3 pt-3 border-t border-[var(--border-subtle)] text-center">
        <p className="text-xs text-[var(--text-muted)]">
          Next epoch in ~{formatTimeRemaining(epoch.secondsToNextEpoch)}
        </p>
      </div>
    </div>
  );
}

// #104 — TPS meter: semicircular gauge for transactions per second
function TpsGauge({ tps }: { tps: number }) {
  // Dynamic scale: at least 10 tx/s, otherwise ~1.5x current value
  const scale = Math.max(10, Math.ceil(tps * 1.5));
  const fraction = Math.min(tps / scale, 1);
  const radius = 50;
  const arcLength = Math.PI * radius; // half circumference
  const color =
    tps >= scale * 0.66 ? 'var(--success)' :
    tps >= scale * 0.33 ? 'var(--accent-blue)' : 'var(--text-muted)';

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Gauge className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">TPS Meter</h3>
      </div>

      <div className="flex items-center justify-center">
        <div className="relative">
          <svg width="140" height="80" viewBox="0 0 120 70">
            {/* Track */}
            <path
              d="M 10 60 A 50 50 0 0 1 110 60"
              fill="none"
              stroke="rgba(255,255,255,0.05)"
              strokeWidth="8"
              strokeLinecap="round"
            />
            {/* Value arc */}
            <path
              d="M 10 60 A 50 50 0 0 1 110 60"
              fill="none"
              stroke={color}
              strokeWidth="8"
              strokeLinecap="round"
              strokeDasharray={`${fraction * arcLength} ${arcLength}`}
              className="transition-all duration-500"
            />
          </svg>
          <div className="absolute inset-x-0 bottom-0 flex flex-col items-center">
            <span className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
              {tps.toFixed(1)}
            </span>
            <span className="text-xs text-[var(--text-muted)]">tx/s</span>
          </div>
        </div>
      </div>

      <div className="mt-3 pt-3 border-t border-[var(--border-subtle)] text-center">
        <p className="text-xs text-[var(--text-muted)]">
          Avg over last 10 blocks · scale 0–{scale} tx/s
        </p>
      </div>
    </div>
  );
}

// #104 — validator participation: masternodes voting this epoch
interface ValidatorParticipationData {
  epoch: number;
  voting: number;
  total: number;
  participationPercent: number | null;
}

function ValidatorParticipationCard() {
  const [data, setData] = useState<ValidatorParticipationData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/consensus/validators?filter=active&limit=500', { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const validators = json?.data?.validators;
        if (!cancelled && json?.success && Array.isArray(validators)) {
          const voting = validators.filter((v: any) => v.votesParticipated > 0).length;
          const participated = validators.reduce((sum: number, v: any) => sum + (v.votesParticipated || 0), 0);
          const expected = validators.reduce((sum: number, v: any) => sum + (v.votesExpected || 0), 0);
          setData({
            epoch: json.data.epoch,
            voting,
            total: validators.length,
            participationPercent: expected > 0 ? Math.round((participated / expected) * 1000) / 10 : null,
          });
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    load();
    const intervalId = setInterval(load, 30000);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  // Supplementary section — stay hidden until data arrives (or on failure)
  if (!data || failed) return null;

  const pct = data.participationPercent;
  const color =
    pct === null ? 'var(--text-muted)' :
    pct >= 90 ? 'var(--success)' :
    pct >= 66 ? 'var(--warning)' : 'var(--critical)';

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-2 mb-4">
        <Users className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">Validator Participation</h3>
      </div>

      <div className="flex items-center justify-center py-2">
        <div className="text-center">
          <p className="text-2xl font-medium font-mono-nums" style={{ color }}>
            {pct === null ? '—' : `${pct}%`}
          </p>
          <p className="text-xs text-[var(--text-muted)] mt-1">of expected votes this epoch</p>
        </div>
      </div>

      <div className="mt-3 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between text-xs">
        <span className="text-[var(--text-muted)]">
          <span className="font-mono-nums text-[var(--text-primary)]">{data.voting}</span>
          {' / '}
          <span className="font-mono-nums text-[var(--text-primary)]">{data.total}</span>
          {' masternodes voting'}
        </span>
        <span className="text-[var(--text-muted)]">
          Epoch <span className="font-mono-nums text-[var(--accent-blue)]">{data.epoch}</span>
        </span>
      </div>
    </div>
  );
}

// #104 — fork monitor: highlights client disagreements from fork-status probe
interface ForkStatusClient {
  name: string;
  blockHash: string;
  blockHeight: number;
  clientType?: string;
}

interface ForkStatus {
  forked: boolean;
  divergenceBlock: number | null;
  majorityHash?: string;
  clients: ForkStatusClient[];
}

function hashPrefix(hash: string | undefined): string {
  if (!hash) return '—';
  return hash.length > 12 ? `${hash.slice(0, 10)}…` : hash;
}

function ForkMonitorCard() {
  const [data, setData] = useState<ForkStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/network/fork-status', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json && Array.isArray(json.clients)) {
          setData(json);
        }
      } catch {
        // Supplementary — keep last known state on failure
      }
    };
    load();
    const intervalId = setInterval(load, 15000);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  if (!data) return null;

  const statusColor = data.forked ? 'var(--critical)' : 'var(--success)';

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <GitFork className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Fork Monitor</h3>
        </div>
        <span
          className="text-xs font-medium px-2 py-0.5 rounded-full"
          style={{ color: statusColor, backgroundColor: `color-mix(in srgb, ${statusColor} 12%, transparent)` }}
        >
          {data.forked ? 'Fork detected' : 'Clients in sync'}
        </span>
      </div>

      {data.forked && data.divergenceBlock !== null && (
        <p className="text-xs text-[var(--critical)] mb-3">
          Client disagreement at block{' '}
          <span className="font-mono-nums">{formatNumber(data.divergenceBlock)}</span>
        </p>
      )}

      {data.clients.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">No clients reporting block hashes right now.</p>
      ) : (
        <div className="space-y-1.5 max-h-[160px] overflow-y-auto scrollbar-thin">
          {data.clients.map((client) => {
            // Highlight clients that disagree with the majority hash
            const disagrees = data.forked && data.majorityHash !== undefined && client.blockHash !== data.majorityHash;
            return (
              <div
                key={client.name}
                className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 border"
                style={disagrees
                  ? { borderColor: 'var(--critical)', backgroundColor: 'rgba(239,68,68,0.08)' }
                  : { borderColor: 'var(--border-subtle)' }}
              >
                <span className="text-xs text-[var(--text-primary)] truncate">
                  {client.name}
                  {disagrees && <span className="text-[var(--critical)] ml-1.5">diverged</span>}
                </span>
                <span className="text-xs font-mono whitespace-nowrap">
                  <span className={disagrees ? 'text-[var(--critical)]' : 'text-[var(--accent-blue)]'}>
                    #{formatNumber(client.blockHeight)}
                  </span>
                  <span className="text-[var(--text-muted)] ml-2">{hashPrefix(client.blockHash)}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function LastBlocksTable({ blocks }: { blocks: NetworkStats['lastBlocks'] }) {
  return (
    <div className="card-xdc overflow-hidden">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Box className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Last 25 Blocks</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">Auto-refreshing</span>
      </div>
      
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">#</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Block</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Txns</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Gas Used</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Miner</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Time</th>
            </tr>
          </thead>
          <tbody>
            {blocks.map((block, index) => (
              <tr 
                key={block.number} 
                className="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
              >
                <td className="py-2.5 px-2 text-xs text-[var(--text-muted)]">{index + 1}</td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--accent-blue)]">
                    {formatNumber(block.number)}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className={`text-xs font-mono ${block.txCount > 0 ? 'text-[var(--success)]' : 'text-[var(--text-muted)]'}`}>
                    {block.txCount}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs text-[var(--text-primary)]">
                    {(block.gasUsed / 1e6).toFixed(2)}M
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--text-secondary)]">
                    {block.miner}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs text-[var(--text-muted)]">{block.time}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function NodePerformanceTable({ nodes }: { nodes: NodeInfo[] }) {
  return (
    <div className="card-xdc overflow-hidden">
      <div className="flex items-center gap-2 mb-4">
        <Server className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <h3 className="text-sm font-medium text-[var(--text-primary)]">Node Performance</h3>
      </div>
      
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Node</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Location</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Peers</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Block</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Status</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((node) => (
              <tr 
                key={node.id} 
                className="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
              >
                <td className="py-2.5 px-2">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${
                      node.status === 'healthy' ? 'bg-[var(--success)]' : 
                      node.status === 'syncing' ? 'bg-[var(--warning)]' : 'bg-[var(--critical)]'
                    }`}></span>
                    <span className="text-xs font-medium text-[var(--text-primary)]">{node.name}</span>
                  </div>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs text-[var(--text-secondary)]">{node.ipv4 || '—'}</span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--text-primary)]">{node.peerCount}</span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--accent-blue)]">
                    {formatNumber(node.blockHeight)}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className={`text-xs capitalize ${
                    node.status === 'healthy' ? 'text-[var(--success)]' : 
                    node.status === 'syncing' ? 'text-[var(--warning)]' : 'text-[var(--critical)]'
                  }`}>
                    {node.status}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RpcHealthTable({ endpoints, storageReady }: { endpoints: RpcEndpointHealth[]; storageReady: boolean }) {
  return (
    <div className="card-xdc overflow-hidden mt-4">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Globe className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Public RPC Health (synthetic probes, 24h)</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">Probed from this host</span>
      </div>

      {!storageReady && (
        <p className="text-xs text-[var(--warning)] mb-3">
          Probe storage not initialized yet — apply migration 108 to start collecting data.
        </p>
      )}

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Endpoint</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Status</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Uptime</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Avg</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">P95</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Block</th>
              <th className="text-left py-2 px-2 text-xs font-medium text-[var(--text-muted)] uppercase">Last Error</th>
            </tr>
          </thead>
          <tbody>
            {endpoints.map((ep) => (
              <tr
                key={`${ep.endpointUrl}-${ep.region}`}
                className="border-b border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
              >
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--accent-blue)] break-all">{ep.endpointUrl}</span>
                </td>
                <td className="py-2.5 px-2">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${
                      !ep.available ? 'bg-[var(--text-muted)]' :
                      ep.lastOk ? 'bg-[var(--success)]' : 'bg-[var(--critical)]'
                    }`}></span>
                    <span className="text-xs text-[var(--text-secondary)]">
                      {!ep.available ? 'no data' : ep.lastOk ? 'up' : 'down'}
                    </span>
                  </div>
                </td>
                <td className="py-2.5 px-2">
                  <span className={`text-xs font-mono ${
                    ep.uptimePct === null ? 'text-[var(--text-muted)]' :
                    ep.uptimePct >= 99 ? 'text-[var(--success)]' :
                    ep.uptimePct >= 90 ? 'text-[var(--warning)]' : 'text-[var(--critical)]'
                  }`}>
                    {ep.uptimePct === null ? '—' : `${ep.uptimePct}%`}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--text-primary)]">
                    {ep.avgLatencyMs === null ? '—' : `${ep.avgLatencyMs}ms`}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--text-primary)]">
                    {ep.p95LatencyMs === null ? '—' : `${ep.p95LatencyMs}ms`}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs font-mono text-[var(--text-secondary)]">
                    {ep.lastBlockNumber === null ? '—' : formatNumber(ep.lastBlockNumber)}
                  </span>
                </td>
                <td className="py-2.5 px-2">
                  <span className="text-xs text-[var(--text-muted)]">{ep.lastError ?? '—'}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Protocol-upgrade events (#502) ─────────────────────────────────────────

interface UpgradeEventData {
  available: boolean;
  epochBoundaries: Array<{ epoch: number; startBlock: number; endBlock: number; isCurrent: boolean }>;
  validatorSetChanges: Array<{
    epoch: number;
    added: string[];
    removed: string[];
    retained: number;
    previousCount: number;
    count: number;
    changed: boolean;
  }>;
  upgrades: Array<{
    id: number;
    name: string;
    network: string;
    status: string;
    targetBlock: number | null;
    countdown: { blocksRemaining: number; secondsRemaining: number; reached: boolean; estimatedTime: string } | null;
    adoption: { totalNodes: number; readyNodes: number; adoptionPercent: number; staleNodes: Array<{ nodeId: string; clientVersion: string }> };
  }>;
}

function UpgradeEventsSection() {
  const [data, setData] = useState<UpgradeEventData | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/network/upgrades', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && json.data?.available) {
          setData(json.data);
        }
      } catch {
        // Section is supplementary — stay hidden on failure
      }
    };
    load();
    const intervalId = setInterval(load, 30000);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  if (!data) return null;

  const statusColor = (status: string) =>
    status === 'completed' ? 'var(--success)' :
    status === 'active' ? 'var(--warning)' : 'var(--accent-blue)';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
      <div className="card-xdc">
        <div className="flex items-center gap-2 mb-4">
          <ArrowUpCircle className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Protocol Upgrades</h3>
        </div>

        {data.upgrades.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">No protocol upgrades scheduled.</p>
        ) : (
          <div className="space-y-4">
            {data.upgrades.map((u) => (
              <div key={u.id} className="border-b border-[var(--border-subtle)] pb-3 last:border-0 last:pb-0">
                <div className="flex items-center justify-between mb-1">
                  <span className="text-sm font-medium text-[var(--text-primary)]">{u.name}</span>
                  <span
                    className="text-xs font-medium px-2 py-0.5 rounded-full capitalize"
                    style={{ color: statusColor(u.status), backgroundColor: `color-mix(in srgb, ${statusColor(u.status)} 12%, transparent)` }}
                  >
                    {u.status}
                  </span>
                </div>
                {u.targetBlock !== null && u.countdown && (
                  <p className="text-xs text-[var(--text-muted)] mb-2">
                    Target block <span className="font-mono text-[var(--accent-blue)]">{formatNumber(u.targetBlock)}</span>
                    {u.countdown.reached
                      ? ' — reached'
                      : ` — ${formatNumber(u.countdown.blocksRemaining)} blocks (~${formatTimeRemaining(u.countdown.secondsRemaining)}) remaining`}
                  </p>
                )}
                <div className="flex items-center gap-2">
                  <div className="flex-1 h-2 rounded-full bg-[var(--bg-hover)] overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${Math.min(100, u.adoption.adoptionPercent)}%`,
                        backgroundColor: u.adoption.adoptionPercent >= 90 ? 'var(--success)' : u.adoption.adoptionPercent >= 50 ? 'var(--warning)' : 'var(--critical)',
                      }}
                    />
                  </div>
                  <span className="text-xs font-mono text-[var(--text-primary)]">
                    {u.adoption.adoptionPercent}%
                  </span>
                </div>
                <p className="text-xs text-[var(--text-muted)] mt-1">
                  {u.adoption.readyNodes}/{u.adoption.totalNodes} nodes on required version
                </p>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card-xdc">
        <div className="flex items-center gap-2 mb-4">
          <Users className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Epoch Events</h3>
        </div>

        <div className="flex flex-wrap gap-1.5 mb-4">
          {data.epochBoundaries.map((b) => (
            <span
              key={b.epoch}
              className="text-xs font-mono px-2 py-1 rounded-xl border border-[var(--border-subtle)]"
              style={b.isCurrent
                ? { color: 'var(--accent-blue)', backgroundColor: 'rgba(59,130,246,0.08)' }
                : { color: 'var(--text-muted)' }}
              title={`Epoch ${b.epoch}: blocks ${formatNumber(b.startBlock)}–${formatNumber(b.endBlock)}`}
            >
              E{b.epoch} @{formatNumber(b.startBlock)}
            </span>
          ))}
        </div>

        {data.validatorSetChanges.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">No validator-set history available.</p>
        ) : (
          <div className="space-y-2">
            {data.validatorSetChanges.map((d) => (
              <div key={d.epoch} className="flex items-center justify-between text-xs border-b border-[var(--border-subtle)] pb-2 last:border-0 last:pb-0">
                <span className="text-[var(--text-primary)] font-medium">Epoch {d.epoch}</span>
                <span className="text-[var(--text-muted)]">
                  {d.previousCount} → {d.count} validators
                </span>
                <span className="font-mono">
                  {d.added.length > 0 && <span className="text-[var(--success)]">+{d.added.length} </span>}
                  {d.removed.length > 0 && <span className="text-[var(--critical)]">−{d.removed.length}</span>}
                  {!d.changed && <span className="text-[var(--text-muted)]">no change</span>}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <DashboardLayout>
      <div className="h-8 w-48 bg-[var(--bg-hover)] rounded-xl animate-pulse mb-6"></div>
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4 mb-6">
        {[...Array(6)].map((_, i) => (
          <div key={i} className="h-24 bg-[var(--bg-hover)] rounded-xl animate-pulse"></div>
        ))}
      </div>
    </DashboardLayout>
  );
}

export default function NetworkPage() {
  const [stats, setStats] = useState<NetworkStats | null>(null);
  const [nodes, setNodes] = useState<NodeInfo[]>([]);
  const [rpcEndpoints, setRpcEndpoints] = useState<RpcEndpointHealth[]>([]);
  const [rpcStorageReady, setRpcStorageReady] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statsStale, setStatsStale] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(0);
  const retryDelayRef = useRef(BACKOFF_BASE_MS);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchData = useCallback(async () => {
    try {
      setError(null);

      const statsRes = await fetch('/api/v1/network/stats', { cache: 'no-store' });
      if (statsRes.ok) {
        const statsData = await statsRes.json();
        if (statsData.stale) {
          // Backend returned stale cached data — mark degraded but still render
          setStats(statsData);
          setStatsStale(true);
          // Schedule a faster retry using exponential backoff
          retryDelayRef.current = Math.min(retryDelayRef.current * 2, BACKOFF_MAX_MS);
          retryTimerRef.current = setTimeout(fetchData, retryDelayRef.current);
        } else {
          setStats(statsData);
          setStatsStale(false);
          retryDelayRef.current = BACKOFF_BASE_MS; // reset on success
        }
      } else {
        setStatsStale(true);
        if (!stats) setError('Network stats temporarily unavailable — retrying automatically');
        retryDelayRef.current = Math.min(retryDelayRef.current * 2, BACKOFF_MAX_MS);
        retryTimerRef.current = setTimeout(fetchData, retryDelayRef.current);
      }

      const fleetRes = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
      if (fleetRes.ok) {
        const fleetData = await fleetRes.json();
        setNodes(fleetData.nodes?.slice(0, 10) || []);
      }

      // Issue #491 — synthetic RPC probe health; failure here must not
      // break the rest of the page.
      try {
        const rpcRes = await fetch('/api/v1/network/rpc-health', { cache: 'no-store' });
        if (rpcRes.ok) {
          const rpcData = await rpcRes.json();
          setRpcEndpoints(rpcData.data?.endpoints || []);
          setRpcStorageReady(rpcData.data?.storageReady !== false);
        }
      } catch {
        // keep last known RPC health
      }

      setLastUpdated(0);
    } catch (err) {
      console.error('Error fetching data:', err);
      setStatsStale(true);
      if (!stats) setError('Network stats temporarily unavailable — retrying automatically');
      retryDelayRef.current = Math.min(retryDelayRef.current * 2, BACKOFF_MAX_MS);
      retryTimerRef.current = setTimeout(fetchData, retryDelayRef.current);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    const intervalId = setInterval(fetchData, REFRESH_INTERVAL);
    return () => {
      clearInterval(intervalId);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [fetchData]);

  useEffect(() => {
    const countdownId = setInterval(() => {
      setLastUpdated(prev => prev + 1);
    }, 1000);
    return () => clearInterval(countdownId);
  }, []);

  if (loading) {
    return <LoadingState />;
  }

  if (!stats) {
    return (
      <DashboardLayout>
        <div className="mb-4 flex items-start gap-3 p-4 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30 text-[var(--warning)]">
          <span className="mt-0.5 text-base">&#9888;</span>
          <div>
            <p className="font-medium text-sm">Network stats temporarily unavailable</p>
            <p className="text-xs opacity-80 mt-0.5">Retrying automatically with exponential backoff — no action needed.</p>
          </div>
          <button
            onClick={fetchData}
            className="ml-auto flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl bg-[var(--warning)]/10 hover:bg-[var(--warning)]/20 border border-[var(--warning)]/30 transition-colors"
          >
            <RefreshCw className="w-3 h-3" />
            Retry now
          </button>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
            <div>
              <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-3">
                <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                Network Stats
              </h1>
              <p className="text-sm text-[var(--text-muted)] mt-1">
                Real-time XDC network monitoring
                {!statsStale && lastUpdated < 3 && (
                  <span className="inline-flex items-center gap-1 ml-2">
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]"></span>
                    </span>
                    <span className="text-[var(--success)] text-xs">Live</span>
                  </span>
                )}
                {statsStale && (
                  <span className="inline-flex items-center gap-1 ml-2 text-[var(--warning)] text-xs">
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--warning)] opacity-60"></span>
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--warning)]"></span>
                    </span>
                    Stale — retrying
                  </span>
                )}
              </p>
            </div>

            <button
              onClick={fetchData}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl text-sm text-[var(--text-primary)] transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              Refresh
            </button>
          </div>

          {statsStale && (
            <div className="mb-4 flex items-start gap-3 p-3 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/30">
              <span className="text-[var(--warning)] text-sm mt-0.5">&#9888;</span>
              <p className="text-xs text-[var(--warning)]">
                Network stats are temporarily unavailable. Showing last known values — retrying automatically.
              </p>
              <button
                onClick={fetchData}
                className="ml-auto flex-shrink-0 flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-xl bg-[var(--warning)]/10 hover:bg-[var(--warning)]/20 border border-[var(--warning)]/30 text-[var(--warning)] transition-colors"
              >
                <RefreshCw className="w-3 h-3" />
                Retry
              </button>
            </div>
          )}

          {error && !statsStale && (
            <div className="mb-6 p-4 rounded-xl bg-[var(--critical)]/10 border border-[var(--critical)]/30 text-[var(--critical)]">
              {error}
            </div>
          )}

          <SectionLabel>network overview</SectionLabel>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-6">
            <StatCard
              label="Best Block"
              value={formatNumber(stats.bestBlock)}
              icon={Hash}
              color="var(--accent-blue)"
              pulse
              stale={statsStale}
            />

            <StatCard
              label="Avg Block Time"
              value={`${stats.avgBlockTime}s`}
              subValue="~2s target"
              icon={Clock}
              color="var(--success)"
              stale={statsStale}
            />

            <StatCard
              label="Gas Price"
              value={stats.gasPrice}
              icon={Zap}
              color="var(--warning)"
              stale={statsStale}
            />

            <StatCard
              label="Active Nodes"
              value={stats.activeNodes}
              icon={Server}
              color="var(--purple)"
              stale={statsStale}
            />

            <StatCard
              label="TPS"
              value={stats.tps.toFixed(1)}
              subValue="avg"
              icon={TrendingUp}
              color="var(--pink)"
              stale={statsStale}
            />

            <StatCard
              label="Pending Txs"
              value={stats.pendingTxs}
              icon={BarChart3}
              color="var(--text-muted)"
              stale={statsStale}
            />
          </div>

          <SectionLabel>block production</SectionLabel>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
            <BlockTimeChart data={stats.blockTimes} />
            <TransactionsChart data={stats.txsPerBlock} />
            <GasUsageChart data={stats.gasPerBlock} gasLimit={stats.gasLimit} />
            <EpochProgress epoch={stats.epoch} />
          </div>

          <SectionLabel>consensus</SectionLabel>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-6">
            <TpsGauge tps={stats.tps} />
            <ValidatorParticipationCard />
            <ForkMonitorCard />
          </div>

          <SectionLabel>gas &amp; mempool</SectionLabel>
          <div className="mb-6">
            <GasOraclePanel />
          </div>

          <div className="mb-6">
            <MempoolPanel />
          </div>
          <UpgradeEventsSection />

          <SectionLabel>fork monitor</SectionLabel>
          <DivergenceWatchdog />

          <SectionLabel>nodes</SectionLabel>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
            <LastBlocksTable blocks={stats.lastBlocks} />
            <NodePerformanceTable nodes={nodes} />
          </div>

          {/* #750 — per-node seal→import latency, nodes × recent blocks */}
          <SectionLabel>block propagation</SectionLabel>
          <div className="mb-6">
            <PropagationHeatmap />
          </div>

          <RpcHealthTable endpoints={rpcEndpoints} storageReady={rpcStorageReady} />

          {/* #728 — age/size of the official mainnet + Apothem snapshots */}
          <SectionLabel>snapshot freshness</SectionLabel>
          <SnapshotFreshnessPanel />

          {/* #703 — availability/latency/indexed-height lag of public explorers */}
          <SectionLabel>explorer freshness</SectionLabel>
          <ExplorerFreshnessPanel />

          {/* #690 — who watches the watcher: ingestor lag, WS queue depth,
              collector DB write latency + error rates */}
          <SectionLabel>self-monitoring</SectionLabel>
          <SelfMonitoringPanel />
    </DashboardLayout>
  );
}
