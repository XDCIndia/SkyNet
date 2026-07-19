'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  BarChart3,
  Server,
  Trophy,
  Activity,
  TrendingUp,
  Filter,
  ArrowUpDown,
  Cpu,
  HardDrive,
  MemoryStick,
  Wifi,
  Clock,
  Layers,
} from 'lucide-react';

interface BenchmarkNode {
  id: string;
  name: string;
  host: string;
  role: string;
  network: string;
  nodeType: string;
  clientType: string;
  clientVersion: string;
  blockHeight: number;
  syncPercent: number;
  peerCount: number;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  rpcLatencyMs: number;
  collectedAt: string;
  status: string;
  score: number;
  blockDiff: number;
}

interface Stats {
  total: number;
  healthy: number;
  syncing: number;
  degraded: number;
  offline: number;
  avgScore: number;
  topNode: string | null;
}

const THEME = {
  bg: '#0B0F19',
  card: '#111827',
  cardHover: '#161F2E',
  border: 'rgba(255,255,255,0.06)',
  borderHover: 'rgba(255,255,255,0.12)',
  textPrimary: '#F8FAFC',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  healthy: '#22C55E',
  syncing: '#0EA5E9',
  degraded: '#F59E0B',
  offline: '#EF4444',
  accent: '#3B82F6',
};

function statusColor(status: string) {
  if (status === 'healthy') return THEME.healthy;
  if (status === 'syncing') return THEME.syncing;
  if (status === 'degraded') return THEME.degraded;
  return THEME.offline;
}

function resourceColor(v: number) {
  if (v < 50) return THEME.healthy;
  if (v < 80) return THEME.degraded;
  return THEME.offline;
}

function rankColor(i: number) {
  if (i === 0) return '#F59E0B'; // gold
  if (i === 1) return '#A1A1AA'; // silver
  if (i === 2) return '#B45309'; // bronze
  return THEME.textMuted;
}

function GlassCard({ children, style = {}, delay = 0, className = '' }: any) {
  return (
    <div
      className={className}
      style={{
        background: THEME.card,
        border: `1px solid ${THEME.border}`,
        borderRadius: 16,
        boxShadow: '0 4px 24px rgba(0,0,0,0.25)',
        transition: 'all 0.2s ease',
        animationDelay: `${delay}s`,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const color = statusColor(status);
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 999,
        background: `${color}15`,
        color,
        fontSize: 12,
        fontWeight: 600,
        textTransform: 'capitalize',
        border: `1px solid ${color}25`,
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, boxShadow: `0 0 6px ${color}` }} />
      {status}
    </span>
  );
}

function ResourceBar({ label, value }: { label: string; value: number }) {
  const color = resourceColor(value);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 70 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: THEME.textSecondary }}>
        <span>{label}</span>
        <span style={{ color, fontWeight: 600 }}>{Math.round(value)}%</span>
      </div>
      <div style={{ height: 5, background: 'rgba(255,255,255,0.06)', borderRadius: 3, overflow: 'hidden' }}>
        <div
          style={{
            height: '100%',
            width: `${Math.min(value, 100)}%`,
            background: `linear-gradient(90deg, ${color}88, ${color})`,
            borderRadius: 3,
            transition: 'width 0.5s ease',
          }}
        />
      </div>
    </div>
  );
}

function RankBadge({ rank }: { rank: number }) {
  const color = rankColor(rank);
  const isTop3 = rank < 3;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 32,
        height: 32,
        borderRadius: '50%',
        background: isTop3 ? `${color}15` : 'transparent',
        border: isTop3 ? `1px solid ${color}40` : 'none',
        color,
        fontSize: 13,
        fontWeight: 800,
      }}
    >
      {rank + 1}
    </div>
  );
}

function StatCard({
  icon,
  label,
  value,
  subtext,
  color = THEME.textPrimary,
  delay = 0,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  subtext?: string;
  color?: string;
  delay?: number;
}) {
  return (
    <GlassCard
      delay={delay}
      className="group"
      style={{
        padding: 20,
        display: 'flex',
        alignItems: 'flex-start',
        gap: 16,
        cursor: 'default',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 44,
          height: 44,
          borderRadius: 12,
          background: `${color}12`,
          color,
          flexShrink: 0,
        }}
      >
        {icon}
      </div>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, color: THEME.textSecondary, fontWeight: 500, letterSpacing: 0.5, marginBottom: 6 }}>
          {label}
        </div>
        <div style={{ fontSize: 28, fontWeight: 800, color, lineHeight: 1 }}>{value}</div>
        {subtext && (
          <div style={{ fontSize: 12, color: THEME.textMuted, marginTop: 6 }}>{subtext}</div>
        )}
      </div>
    </GlassCard>
  );
}

function timeAgo(ts: string) {
  const diff = Date.now() - new Date(ts).getTime();
  const s = Math.floor(diff / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ago`;
  if (m > 0) return `${m}m ago`;
  return `${s}s ago`;
}

function useECharts(
  containerRef: React.RefObject<HTMLDivElement | null>,
  buildOption: (echarts: any) => any,
  deps: React.DependencyList
) {
  const chartRef = useRef<any>(null);

  useEffect(() => {
    let disposed = false;
    let resizeHandler: (() => void) | null = null;

    import('echarts').then((echarts) => {
      if (disposed || !containerRef.current) return;
      const chart = echarts.init(containerRef.current);
      chartRef.current = chart;
      chart.setOption(buildOption(echarts));
      resizeHandler = () => chart.resize();
      window.addEventListener('resize', resizeHandler);
    });

    return () => {
      disposed = true;
      if (resizeHandler) window.removeEventListener('resize', resizeHandler);
      if (chartRef.current) {
        chartRef.current.dispose();
        chartRef.current = null;
      }
    };
  }, deps);
}

function StatusDonutChart({ stats }: { stats: Stats | null }) {
  const chartRef = useRef<HTMLDivElement>(null);

  useECharts(chartRef, () => {
    const data = [
      { value: stats?.healthy ?? 0, name: 'Healthy', itemStyle: { color: THEME.healthy } },
      { value: stats?.syncing ?? 0, name: 'Syncing', itemStyle: { color: THEME.syncing } },
      { value: stats?.degraded ?? 0, name: 'Degraded', itemStyle: { color: THEME.degraded } },
      { value: stats?.offline ?? 0, name: 'Offline', itemStyle: { color: THEME.offline } },
    ].filter((d) => d.value > 0);

    return {
      backgroundColor: 'transparent',
      tooltip: { trigger: 'item', backgroundColor: THEME.card, borderColor: THEME.border, textStyle: { color: THEME.textPrimary } },
      legend: { show: false },
      series: [
        {
          name: 'Status',
          type: 'pie',
          radius: ['55%', '80%'],
          center: ['50%', '50%'],
          avoidLabelOverlap: false,
          itemStyle: { borderRadius: 6, borderColor: THEME.card, borderWidth: 2 },
          label: { show: false },
          emphasis: { label: { show: true, fontSize: 14, fontWeight: 'bold', color: THEME.textPrimary } },
          data,
        },
      ],
    };
  }, [stats]);

  return <div ref={chartRef} style={{ width: '100%', height: 220 }} />;
}

function MetricBarChart({ nodes, metric }: { nodes: BenchmarkNode[]; metric: string }) {
  const chartRef = useRef<HTMLDivElement>(null);

  const metricConfig: Record<string, { label: string; get: (n: BenchmarkNode) => number; color: (n: BenchmarkNode) => string }> = {
    score: { label: 'Score', get: (n) => n.score, color: (n) => (n.score >= 80 ? THEME.healthy : n.score >= 50 ? THEME.degraded : THEME.offline) },
    blockHeight: { label: 'Block Height', get: (n) => n.blockHeight, color: () => THEME.accent },
    syncPercent: { label: 'Sync %', get: (n) => n.syncPercent, color: (n) => (n.syncPercent >= 100 ? THEME.healthy : THEME.syncing) },
    peerCount: { label: 'Peers', get: (n) => n.peerCount, color: () => '#38BDF8' },
    cpuPercent: { label: 'CPU %', get: (n) => n.cpuPercent, color: (n) => resourceColor(n.cpuPercent) },
    memoryPercent: { label: 'RAM %', get: (n) => n.memoryPercent, color: (n) => resourceColor(n.memoryPercent) },
    diskPercent: { label: 'Disk %', get: (n) => n.diskPercent, color: (n) => resourceColor(n.diskPercent) },
    rpcLatencyMs: { label: 'Latency (ms)', get: (n) => n.rpcLatencyMs, color: () => '#F472B6' },
    blockDiff: { label: 'Block Diff', get: (n) => n.blockDiff, color: () => THEME.accent },
  };

  const config = metricConfig[metric] || metricConfig.score;
  if (!config) return null;

  useECharts(chartRef, () => {
    const sorted = [...nodes].sort((a, b) => config.get(a) - config.get(b)).slice(-10);
    const values = sorted.map((n) => config.get(n));
    const max = values.length ? Math.max(...values, 1) : 100;

    return {
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', backgroundColor: THEME.card, borderColor: THEME.border, textStyle: { color: THEME.textPrimary } },
      grid: { left: 16, right: 40, top: 16, bottom: 16, containLabel: true },
      xAxis: { type: 'value', min: 0, max, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.04)' } }, axisLabel: { color: THEME.textMuted } },
      yAxis: {
        type: 'category',
        data: sorted.map((n) => n.name.replace('sandbox-', '')),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: THEME.textSecondary, fontSize: 11 },
      },
      series: [
        {
          type: 'bar',
          data: sorted.map((n) => ({
            value: config.get(n),
            itemStyle: { color: config.color(n), borderRadius: [0, 4, 4, 0] },
          })),
          barWidth: 14,
          label: { show: true, position: 'right', color: THEME.textPrimary, fontSize: 11, formatter: '{c}' },
        },
      ],
    };
  }, [nodes, metric]);

  return <div ref={chartRef} style={{ width: '100%', height: 220 }} />;
}

function ResourceChart({ nodes }: { nodes: BenchmarkNode[] }) {
  const chartRef = useRef<HTMLDivElement>(null);

  useECharts(chartRef, () => {
    const names = nodes.map((n) => n.name.replace('sandbox-', ''));
    return {
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', backgroundColor: THEME.card, borderColor: THEME.border, textStyle: { color: THEME.textPrimary } },
      legend: { data: ['CPU', 'RAM', 'Disk'], textStyle: { color: THEME.textSecondary }, bottom: 0 },
      grid: { left: 16, right: 16, top: 16, bottom: 36, containLabel: true },
      xAxis: { type: 'category', data: names, axisLabel: { color: THEME.textMuted, fontSize: 10, rotate: 30 }, axisLine: { lineStyle: { color: THEME.border } } },
      yAxis: { type: 'value', max: 100, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.04)' } }, axisLabel: { color: THEME.textMuted } },
      series: [
        { name: 'CPU', type: 'bar', data: nodes.map((n) => n.cpuPercent), itemStyle: { color: '#60A5FA', borderRadius: [3, 3, 0, 0] }, barGap: '20%' },
        { name: 'RAM', type: 'bar', data: nodes.map((n) => n.memoryPercent), itemStyle: { color: '#A78BFA', borderRadius: [3, 3, 0, 0] } },
        { name: 'Disk', type: 'bar', data: nodes.map((n) => n.diskPercent), itemStyle: { color: '#F472B6', borderRadius: [3, 3, 0, 0] } },
      ],
    };
  }, [nodes]);

  return <div ref={chartRef} style={{ width: '100%', height: 240 }} />;
}

export default function NodeBenchmarkPage() {
  const [nodes, setNodes] = useState<BenchmarkNode[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [filters, setFilters] = useState({ networks: [] as string[], roles: [] as string[] });
  const [loading, setLoading] = useState(true);
  const [network, setNetwork] = useState('all');
  const [role, setRole] = useState('all');
  const [sortBy, setSortBy] = useState<
    'score' | 'blockHeight' | 'syncPercent' | 'peerCount' | 'cpuPercent' | 'memoryPercent' | 'diskPercent' | 'rpcLatencyMs' | 'blockDiff' | 'name'
  >('score');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  const fetchData = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (network !== 'all') params.set('network', network);
      if (role !== 'all') params.set('role', role);
      const res = await fetch(`/api/v2/nodes/benchmark?${params.toString()}`, { cache: 'no-store' });
      const data = await res.json();
      if (data.success) {
        setNodes(data.data.nodes);
        setStats(data.data.stats);
        setFilters(data.data.filters);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }, [network, role]);

  useEffect(() => {
    fetchData();
    const t = setInterval(fetchData, 30000);
    return () => clearInterval(t);
  }, [fetchData]);

  const sortedNodes = useMemo(() => {
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...nodes].sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'score') cmp = b.score - a.score;
      else if (sortBy === 'blockHeight') cmp = b.blockHeight - a.blockHeight;
      else if (sortBy === 'syncPercent') cmp = b.syncPercent - a.syncPercent;
      else if (sortBy === 'peerCount') cmp = b.peerCount - a.peerCount;
      else if (sortBy === 'cpuPercent') cmp = b.cpuPercent - a.cpuPercent;
      else if (sortBy === 'memoryPercent') cmp = b.memoryPercent - a.memoryPercent;
      else if (sortBy === 'diskPercent') cmp = b.diskPercent - a.diskPercent;
      else if (sortBy === 'rpcLatencyMs') cmp = b.rpcLatencyMs - a.rpcLatencyMs;
      else if (sortBy === 'blockDiff') cmp = b.blockDiff - a.blockDiff;
      else if (sortBy === 'name') cmp = a.name.localeCompare(b.name);
      return cmp * dir;
    });
  }, [nodes, sortBy, sortDirection]);

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '60vh',
          color: THEME.textSecondary,
          flexDirection: 'column',
          gap: 16,
        }}
      >
        <div
          style={{
            width: 40,
            height: 40,
            border: `3px solid ${THEME.border}`,
            borderTopColor: THEME.accent,
            borderRadius: '50%',
            animation: 'spin 1s linear infinite',
          }}
        />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        Loading benchmark data...
      </div>
    );
  }

  return (
    <div style={{ padding: '28px 32px', maxWidth: 1600, margin: '0 auto' }}>
      {/* Header */}
      <div style={{ marginBottom: 28 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
          <BarChart3 className="w-7 h-7" style={{ color: THEME.accent }} />
          <h1
            style={{
              fontSize: 30,
              fontWeight: 800,
              color: THEME.textPrimary,
              margin: 0,
              letterSpacing: -0.5,
            }}
          >
            Node Benchmarking
          </h1>
        </div>
        <p style={{ fontSize: 14, color: THEME.textSecondary, margin: 0, maxWidth: 600 }}>
          Compare node performance across the fleet. Rankings are computed from sync state, peer count, CPU, memory, and disk usage.
        </p>
      </div>

      {/* Stats */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16, marginBottom: 24 }}>
        <StatCard
          icon={<Server className="w-5 h-5" />}
          label="TOTAL NODES"
          value={stats?.total ?? 0}
          subtext={`${filters.networks.length} network${filters.networks.length !== 1 ? 's' : ''} monitored`}
          color={THEME.textPrimary}
          delay={0}
        />
        <StatCard
          icon={<TrendingUp className="w-5 h-5" />}
          label="AVG SCORE"
          value={stats?.avgScore ?? 0}
          subtext={stats && stats.avgScore >= 80 ? 'Fleet is healthy' : stats && stats.avgScore >= 50 ? 'Fleet needs attention' : 'Critical state'}
          color={stats && stats.avgScore >= 80 ? THEME.healthy : stats && stats.avgScore >= 50 ? THEME.degraded : THEME.offline}
          delay={0.05}
        />
        <StatCard
          icon={<Trophy className="w-5 h-5" />}
          label="TOP NODE"
          value={<span style={{ fontSize: 18, wordBreak: 'break-all' }}>{stats?.topNode || '—'}</span>}
          subtext="Highest composite health score"
          color={THEME.healthy}
          delay={0.1}
        />
        <StatCard
          icon={<Activity className="w-5 h-5" />}
          label="HEALTH BREAKDOWN"
          value={<span style={{ fontSize: 20 }}>
              <span style={{ color: THEME.healthy }}>{stats?.healthy ?? 0}</span>
              <span style={{ color: THEME.textMuted, margin: '0 6px' }}>/</span>
              <span style={{ color: THEME.syncing }}>{stats?.syncing ?? 0}</span>
              <span style={{ color: THEME.textMuted, margin: '0 6px' }}>/</span>
              <span style={{ color: THEME.degraded }}>{stats?.degraded ?? 0}</span>
              <span style={{ color: THEME.textMuted, margin: '0 6px' }}>/</span>
              <span style={{ color: THEME.offline }}>{stats?.offline ?? 0}</span>
            </span>}
          subtext="Healthy / Syncing / Degraded / Offline"
          color={THEME.textPrimary}
          delay={0.15}
        />
      </div>

      {/* Charts */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, marginBottom: 24 }}>
        <GlassCard delay={0.18} style={{ padding: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Activity className="w-4 h-4" style={{ color: THEME.accent }} />
            <span style={{ fontSize: 13, fontWeight: 700, color: THEME.textPrimary }}>Status Breakdown</span>
          </div>
          <StatusDonutChart stats={stats} />
        </GlassCard>

        <GlassCard delay={0.22} style={{ padding: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Trophy className="w-4 h-4" style={{ color: THEME.accent }} />
            <span style={{ fontSize: 13, fontWeight: 700, color: THEME.textPrimary }}>
              {sortBy === 'name' ? 'Score Ranking' : `${sortBy.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase())} Comparison`}
            </span>
          </div>
          <MetricBarChart nodes={sortedNodes} metric={sortBy === 'name' ? 'score' : sortBy} />
        </GlassCard>

        <GlassCard delay={0.26} style={{ padding: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Cpu className="w-4 h-4" style={{ color: THEME.accent }} />
            <span style={{ fontSize: 13, fontWeight: 700, color: THEME.textPrimary }}>Resource Usage</span>
          </div>
          <ResourceChart nodes={sortedNodes} />
        </GlassCard>
      </div>

      {/* Controls */}
      <GlassCard
        delay={0.2}
        style={{
          padding: '16px 20px',
          marginBottom: 20,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: THEME.textSecondary }}>
            <Filter className="w-4 h-4" />
            <span style={{ fontSize: 13, fontWeight: 500 }}>Filter:</span>
          </div>
          <select
            value={network}
            onChange={(e) => setNetwork(e.target.value)}
            style={{
              background: 'rgba(255,255,255,0.04)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              padding: '8px 12px',
              borderRadius: 10,
              fontSize: 13,
              outline: 'none',
              cursor: 'pointer',
            }}
          >
            <option value="all">All Networks</option>
            {filters.networks.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value)}
            style={{
              background: 'rgba(255,255,255,0.04)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              padding: '8px 12px',
              borderRadius: 10,
              fontSize: 13,
              outline: 'none',
              cursor: 'pointer',
            }}
          >
            <option value="all">All Roles</option>
            {filters.roles.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: THEME.textSecondary }}>
            <ArrowUpDown className="w-4 h-4" />
            <span style={{ fontSize: 13, fontWeight: 500 }}>Compare by:</span>
          </div>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as any)}
            style={{
              background: 'rgba(255,255,255,0.04)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              padding: '8px 12px',
              borderRadius: 10,
              fontSize: 13,
              outline: 'none',
              cursor: 'pointer',
            }}
          >
            <option value="score">Health Score</option>
            <option value="blockHeight">Block Height</option>
            <option value="syncPercent">Sync %</option>
            <option value="peerCount">Peer Count</option>
            <option value="cpuPercent">CPU Usage</option>
            <option value="memoryPercent">Memory Usage</option>
            <option value="diskPercent">Disk Usage</option>
            <option value="rpcLatencyMs">RPC Latency</option>
            <option value="blockDiff">Block Diff</option>
            <option value="name">Node Name</option>
          </select>
          <button
            onClick={() => setSortDirection((d) => (d === 'desc' ? 'asc' : 'desc'))}
            title="Toggle sort direction"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 34,
              height: 34,
              borderRadius: 10,
              background: 'rgba(255,255,255,0.04)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              cursor: 'pointer',
            }}
          >
            {sortDirection === 'desc' ? '↓' : '↑'}
          </button>
        </div>
      </GlassCard>

      {/* Leaderboard */}
      <GlassCard delay={0.25} style={{ padding: 8, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'separate', borderSpacing: '0 4px', fontSize: 13 }}>
            <thead>
              <tr>
                {['Rank', 'Node', 'Network', 'Status', 'Score', 'Block', 'Sync', 'Peers', 'Resources', 'Latency', 'Seen'].map((h) => (
                  <th
                    key={h}
                    style={{
                      padding: '14px 16px',
                      textAlign: h === 'Node' || h === 'Network' || h === 'Status' || h === 'Resources' ? 'left' : 'right',
                      color: THEME.textMuted,
                      fontWeight: 600,
                      fontSize: 11,
                      letterSpacing: 0.5,
                      textTransform: 'uppercase',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sortedNodes.map((n, i) => {
                const isTop3 = i < 3;
                return (
                  <tr
                    key={n.id}
                    style={{
                      background: isTop3 ? 'rgba(255,255,255,0.03)' : 'transparent',
                      transition: 'background 0.15s ease',
                    }}
                    onMouseEnter={(e) => {
                      (e.currentTarget as HTMLTableRowElement).style.background = THEME.cardHover;
                    }}
                    onMouseLeave={(e) => {
                      (e.currentTarget as HTMLTableRowElement).style.background = isTop3 ? 'rgba(255,255,255,0.03)' : 'transparent';
                    }}
                  >
                    <td style={{ padding: '12px 8px' }}>
                      <RankBadge rank={i} />
                    </td>
                    <td style={{ padding: '12px 16px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ fontWeight: 700, color: THEME.textPrimary, fontSize: 14 }}>{n.name}</span>
                        <span style={{ fontSize: 11, color: THEME.textMuted, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <Wifi className="w-3 h-3" />
                          {n.host}
                        </span>
                        <span style={{ fontSize: 10, color: THEME.textMuted, marginTop: 2 }}>{n.clientVersion}</span>
                      </div>
                    </td>
                    <td style={{ padding: '12px 16px', textTransform: 'capitalize' }}>
                      <span style={{ color: THEME.textSecondary, fontWeight: 500 }}>{n.network}</span>
                    </td>
                    <td style={{ padding: '12px 16px' }}>
                      <StatusBadge status={n.status} />
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                      <span
                        style={{
                          fontWeight: 800,
                          fontSize: 16,
                          color: n.score >= 80 ? THEME.healthy : n.score >= 50 ? THEME.degraded : THEME.offline,
                        }}
                      >
                        {n.score}
                      </span>
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right', color: THEME.textPrimary, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                      {n.blockHeight.toLocaleString()}
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                      <span style={{ color: THEME.textPrimary, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                        {Math.round(n.syncPercent)}%
                      </span>
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right', color: THEME.textPrimary, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                      {n.peerCount}
                    </td>
                    <td style={{ padding: '12px 16px' }}>
                      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                        <ResourceBar label="CPU" value={n.cpuPercent} />
                        <ResourceBar label="RAM" value={n.memoryPercent} />
                        <ResourceBar label="Disk" value={n.diskPercent} />
                      </div>
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right', color: THEME.textSecondary, fontVariantNumeric: 'tabular-nums' }}>
                      {n.rpcLatencyMs}ms
                    </td>
                    <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                      <span style={{ color: THEME.textMuted, fontSize: 11, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4 }}>
                        <Clock className="w-3 h-3" />
                        {n.collectedAt ? timeAgo(n.collectedAt) : 'never'}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {sortedNodes.length === 0 && (
                <tr>
                  <td colSpan={11} style={{ padding: 48, textAlign: 'center', color: THEME.textMuted }}>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
                      <Layers className="w-10 h-10" style={{ opacity: 0.3 }} />
                      <span>No nodes found for the selected filters.</span>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </GlassCard>
    </div>
  );
}
