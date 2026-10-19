'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Clock,
  Calendar,
  Search,
  Server,
  AlertCircle,
  Activity,
  Terminal,
  Loader2,
  MapPin,
  Cpu,
  HardDrive,
  MemoryStick,
  Blocks,
  History,
} from 'lucide-react';
import { ReplayStatCard } from './components/ReplayStatCard';
import { ReplayTimeline } from './components/ReplayTimeline';
import { ReplayTabContent } from './components/ReplayTabContent';
import { FleetStatusBadge } from './components/FleetStatusBadge';
import { FleetHistoryCharts } from './components/FleetHistoryCharts';
import {
  FleetHistoryBucket,
  FleetHistoryResponse,
  statusFromHealth,
} from '@/lib/types/fleet-history';

interface ReplayNode {
  nodeId: string;
  name: string;
  role: string;
  location: {
    lat: number | null;
    lng: number | null;
    country: string | null;
    city: string | null;
  };
  collectedAt: string | null;
  blockHeight: number | null;
  peerCount: number | null;
  isSyncing: boolean | null;
  syncPercent: number | null;
  healthScore: number | null;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  clientVersion: string | null;
  clientType: string | null;
}

interface ReplayAlert {
  id: number;
  nodeId: string | null;
  nodeName: string | null;
  severity: string;
  title: string;
  message: string;
  status: string;
  triggeredAt: string;
  resolvedAt: string | null;
  createdAt: string;
}

interface ReplayIncident {
  id: number;
  nodeId: string | null;
  type: string;
  severity: string;
  title: string;
  description: string | null;
  status: string;
  detectedAt: string;
  resolvedAt: string | null;
  context: Record<string, unknown> | null;
}

interface ReplayCommand {
  id: number;
  nodeId: string;
  nodeName: string;
  command: string;
  params: Record<string, unknown> | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  errorMessage: string | null;
}

interface ReplayData {
  timestamp: string;
  requestedNodeIds: string[] | null;
  totalNodes: number;
  nodes: ReplayNode[];
  alerts: ReplayAlert[];
  incidents: ReplayIncident[];
  commands: ReplayCommand[];
}

type TabId = 'nodes' | 'alerts' | 'incidents' | 'commands';

const SEVERITY: Record<string, string> = {
  critical: 'var(--critical)',
  high: '#F97316',
  warning: 'var(--warning)',
  medium: 'var(--warning)',
  low: 'var(--text-muted)',
  info: 'var(--accent-blue)',
};

const TAB_META: { id: TabId; label: string; icon: typeof Server }[] = [
  { id: 'nodes', label: 'Fleet State', icon: Server },
  { id: 'alerts', label: 'Alerts', icon: Activity },
  { id: 'incidents', label: 'Incidents', icon: AlertCircle },
  { id: 'commands', label: 'Commands', icon: Terminal },
];

const PLAY_STEP_MS = 5 * 60 * 1000; // 5 minutes per real second at 1x

function toLocalInputValue(d: Date) {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDate(ts: string | null) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function healthColor(score: number | null) {
  if (score === null || score === undefined) return 'var(--text-muted)';
  if (score >= 80) return 'var(--success)';
  if (score >= 50) return 'var(--warning)';
  return 'var(--critical)';
}

function StatusBadge({ label, color }: { label: string; color: string }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold uppercase tracking-wide border"
      style={{
        background: `${color}15`,
        color,
        borderColor: `${color}25`,
      }}
    >
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: color, boxShadow: `0 0 6px ${color}` }} />
      {label}
    </span>
  );
}

function GlassCard({ children, className = '', style = {} }: { children: React.ReactNode; className?: string; style?: React.CSSProperties }) {
  return (
    <div
      className={`card-xdc ${className}`}
      style={style}
    >
      {children}
    </div>
  );
}

export default function IncidentReplayPage() {
  const router = useRouter();
  const now = useMemo(() => new Date(), []);
  const [endTime, setEndTime] = useState(() => {
    const d = new Date(now);
    d.setMinutes(d.getMinutes() - 5);
    return d;
  });
  const [startTime, setStartTime] = useState(() => {
    const d = new Date(now);
    d.setHours(d.getHours() - 1);
    return d;
  });
  const [currentTime, setCurrentTime] = useState(endTime);
  const [nodeFilter, setNodeFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ReplayData | null>(null);
  const [history, setHistory] = useState<FleetHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('nodes');
  const [isPlaying, setIsPlaying] = useState(false);
  const [speed, setSpeed] = useState(2);
  const abortRef = useRef<AbortController | null>(null);

  const nodeIds = useMemo(() => {
    if (!nodeFilter.trim()) return '';
    return nodeFilter
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(',');
  }, [nodeFilter]);

  const fetchReplay = async (ts: Date, opts?: { signal?: AbortSignal }) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ timestamp: ts.toISOString() });
      if (nodeIds) params.set('nodeIds', nodeIds);
      const res = await fetch(`/api/v1/incidents/replay?${params.toString()}`, {
        cache: 'no-store',
        signal: opts?.signal,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const json: ReplayData = await res.json();
      setData(json);
      setCurrentTime(new Date(json.timestamp));
    } catch (e: any) {
      if (e.name !== 'AbortError') setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchHistory = async (opts?: { signal?: AbortSignal }) => {
    try {
      const params = new URLSearchParams({
        start: startTime.toISOString(),
        end: endTime.toISOString(),
      });
      if (nodeIds) params.set('nodeIds', nodeIds);
      const res = await fetch(`/api/v2/fleet/history?${params.toString()}`, {
        cache: 'no-store',
        signal: opts?.signal,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const json: FleetHistoryResponse = await res.json();
      setHistory(json);
    } catch (e: any) {
      if (e.name !== 'AbortError') setError(e.message);
    }
  };

  const loadSnapshot = async () => {
    setLoading(true);
    setError(null);
    setHistory(null);
    try {
      await Promise.all([fetchReplay(endTime), fetchHistory()]);
    } catch (e: any) {
      console.error('loadSnapshot failed:', e);
      setError(e.message || 'Failed to load snapshot');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSnapshot();
  }, []);

  // Playback timer
  useEffect(() => {
    if (!isPlaying) return;
    const interval = setInterval(() => {
      setCurrentTime((prev) => {
        const next = new Date(prev.getTime() + PLAY_STEP_MS * speed);
        if (next.getTime() >= endTime.getTime()) {
          setIsPlaying(false);
          return endTime;
        }
        return next;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [isPlaying, speed, endTime]);

  // Fetch snapshot when user scrubs or playback advances (debounced)
  useEffect(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const timeout = setTimeout(() => {
      fetchReplay(currentTime, { signal: controller.signal });
    }, 180);

    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [currentTime.getTime(), nodeIds]);

  const stats = useMemo(() => {
    if (!data) return null;
    const online = data.nodes.filter((n) => (n.healthScore || 0) >= 50).length;
    const critical =
      data.alerts.filter((a) => a.severity === 'critical').length +
      data.incidents.filter((i) => i.severity === 'critical').length;
    const avgHealth = data.nodes.length
      ? Math.round(data.nodes.reduce((acc, n) => acc + (n.healthScore || 0), 0) / data.nodes.length)
      : 0;
    return {
      totalNodes: data.nodes.length,
      online,
      degraded: data.nodes.length - online,
      avgHealth,
      alerts: data.alerts.length,
      incidents: data.incidents.length,
      commands: data.commands.length,
      critical,
    };
  }, [data]);

  const timelineMarkers = useMemo(() => {
    if (!data) return [];
    const min = startTime.getTime();
    const max = endTime.getTime();
    const markers: { ts: number; type: 'alert' | 'incident' | 'command' }[] = [];
    data.alerts.forEach((a) => {
      const ts = new Date(a.createdAt).getTime();
      if (ts >= min && ts <= max) markers.push({ ts, type: 'alert' });
    });
    data.incidents.forEach((i) => {
      const ts = new Date(i.detectedAt).getTime();
      if (ts >= min && ts <= max) markers.push({ ts, type: 'incident' });
    });
    data.commands.forEach((c) => {
      const ts = new Date(c.createdAt).getTime();
      if (ts >= min && ts <= max) markers.push({ ts, type: 'command' });
    });
    return markers;
  }, [data, startTime, endTime]);

  const statusSegments = useMemo(() => {
    if (!history?.buckets.length) return [];
    const granularityMs = history.granularityMinutes * 60 * 1000;
    return history.buckets.map((b) => ({
      start: new Date(b.timestamp).getTime(),
      end: new Date(b.timestamp).getTime() + granularityMs,
      status: statusFromHealth(b.avgHealth) as 'healthy' | 'degraded' | 'critical',
    }));
  }, [history]);

  const currentBucket = useMemo(() => {
    if (!history?.buckets.length) return null;
    const ts = currentTime.getTime();
    const found = history.buckets.find((b) => {
      const bts = new Date(b.timestamp).getTime();
      const granularityMs = history.granularityMinutes * 60 * 1000;
      return ts >= bts && ts < bts + granularityMs;
    });
    return found || history.buckets[history.buckets.length - 1] || null;
  }, [history, currentTime]);

  const prevDataRef = useRef<ReplayData | null>(null);
  const [changedNodeIds, setChangedNodeIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!data || !prevDataRef.current) {
      prevDataRef.current = data;
      return;
    }
    const changed = new Set<string>();
    const prevMap = new Map(prevDataRef.current.nodes.map((n) => [n.nodeId, n.healthScore]));
    data.nodes.forEach((n) => {
      const prevHealth = prevMap.get(n.nodeId) ?? null;
      const prevStatus = statusFromHealth(prevHealth);
      const currStatus = statusFromHealth(n.healthScore);
      if (prevStatus !== currStatus) changed.add(n.nodeId);
    });
    setChangedNodeIds(changed);
    prevDataRef.current = data;
  }, [data]);

  const handleScrub = (ts: number) => {
    setIsPlaying(false);
    setCurrentTime(new Date(ts));
  };

  const handlePlay = () => {
    if (currentTime.getTime() >= endTime.getTime()) {
      setCurrentTime(startTime);
    }
    setIsPlaying(true);
  };

  const handleStop = () => {
    setIsPlaying(false);
    setCurrentTime(endTime);
  };

  return (
    <div className="min-h-screen pb-24" style={{ background: 'var(--bg-body)' }}>
      <style>{`
        .replay-row {
          display: grid;
          grid-template-columns: 2fr 1fr 1fr 1fr 1fr 1fr 1fr;
          align-items: center;
          gap: 16px;
          padding: 14px;
          border-radius: 10px;
          background: rgba(255,255,255,0.03);
          border: 1px solid var(--border-subtle);
          transition: all 0.2s ease;
        }
        .replay-row:hover {
          background: rgba(255,255,255,0.05);
          border-color: var(--border-blue-glow);
        }
        .replay-row.status-changed {
          animation: nodeStatusPulse 1.5s ease-in-out 2;
        }
        @keyframes nodeStatusPulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(30,144,255,0); }
          50% { box-shadow: 0 0 0 4px rgba(30,144,255,0.25); border-color: var(--accent-blue); }
        }
        @media(max-width:900px){
          .replay-row { grid-template-columns: 1fr; gap: 8px; }
        }
      `}</style>

      <div className="max-w-[1400px] mx-auto px-6 py-8">
        {/* Header */}
        <div
          className="flex flex-wrap items-start justify-between gap-4 mb-6"
          style={{ opacity: 0, animation: 'fadeIn 0.7s ease 0.1s forwards' }}
        >
          <div>
            <div className="flex items-center gap-3 mb-2">
              <div className="p-2 rounded-xl bg-[var(--bg-active)] border border-[var(--border-blue-glow)]">
                <History className="w-6 h-6 text-[var(--accent-blue)]" />
              </div>
              <h1 className="text-2xl font-extrabold tracking-tight text-gradient">Incident Replay</h1>
            </div>
            <p className="text-sm text-[var(--text-secondary)]">
              Reconstruct and replay fleet state across any time window.
            </p>
          </div>
          <button
            onClick={() => router.push('/')}
            className="px-3.5 py-2 rounded-nav bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-secondary)] text-sm font-semibold hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            ← Back to Dashboard
          </button>
        </div>

        {/* Controls */}
        <GlassCard
          className="mb-5"
          style={{ opacity: 0, animation: 'glassIn 0.7s ease 0.15s forwards' }}
        >
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex-1 min-w-[220px]">
              <label htmlFor="replay-start" className="block text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-1.5">
                Start Time
              </label>
              <div className="relative">
                <Calendar className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  id="replay-start"
                  type="datetime-local"
                  value={toLocalInputValue(startTime)}
                  onChange={(e) => setStartTime(new Date(e.target.value))}
                  className="w-full pl-9 pr-3 py-2 rounded-nav text-sm"
                />
              </div>
            </div>

            <div className="flex-1 min-w-[220px]">
              <label htmlFor="replay-end" className="block text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-1.5">
                End Time
              </label>
              <div className="relative">
                <Clock className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  id="replay-end"
                  type="datetime-local"
                  value={toLocalInputValue(endTime)}
                  onChange={(e) => {
                    const d = new Date(e.target.value);
                    setEndTime(d);
                    setCurrentTime(d);
                  }}
                  className="w-full pl-9 pr-3 py-2 rounded-nav text-sm"
                />
              </div>
            </div>

            <div className="flex-[1.5] min-w-[260px]">
              <label htmlFor="replay-nodes" className="block text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider mb-1.5">
                Filter Nodes (comma-separated UUIDs)
              </label>
              <div className="relative">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  id="replay-nodes"
                  type="text"
                  value={nodeFilter}
                  onChange={(e) => setNodeFilter(e.target.value)}
                  placeholder="e.g. uuid-1, uuid-2"
                  className="w-full pl-9 pr-3 py-2 rounded-nav text-sm"
                />
              </div>
            </div>

            <button
              onClick={() => {
                console.log('Load Snapshot clicked');
                loadSnapshot();
              }}
              disabled={loading}
              className="inline-flex items-center gap-2 px-5 py-2 rounded-nav bg-[var(--accent-blue)] text-white text-sm font-bold hover:opacity-90 disabled:opacity-60 disabled:cursor-not-allowed transition-opacity"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              Load Snapshot
            </button>
          </div>
        </GlassCard>

        {/* Timeline Player */}
        <div style={{ opacity: 0, animation: 'glassIn 0.7s ease 0.2s forwards' }}>
          <ReplayTimeline
            min={startTime.getTime()}
            max={endTime.getTime()}
            current={currentTime.getTime()}
            isPlaying={isPlaying}
            speed={speed}
            markers={timelineMarkers}
            statusSegments={statusSegments}
            onScrub={handleScrub}
            onPlay={handlePlay}
            onPause={() => setIsPlaying(false)}
            onStop={handleStop}
            onSpeedChange={setSpeed}
          />
        </div>

        {history && (
          <div
            className="mt-5"
            style={{ opacity: 0, animation: 'glassIn 0.7s ease 0.25s forwards' }}
          >
            <FleetHistoryCharts
              buckets={history.buckets}
              currentTime={currentTime}
              startTime={startTime}
              endTime={endTime}
            />
          </div>
        )}

        {error && (
          <div
            className="card-xdc mt-5 border-[var(--critical)]"
            style={{
              background: 'rgba(239,68,68,0.08)',
              borderColor: 'rgba(239,68,68,0.25)',
              opacity: 0,
              animation: 'fadeIn 0.4s ease forwards',
            }}
          >
            <div className="flex items-center gap-2 text-[var(--critical)] text-sm">
              <AlertCircle className="w-4 h-4" />
              {error}
            </div>
          </div>
        )}

        {data && stats && (
          <>
            {/* Stats */}
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mt-5">
              <GlassCard
                className="flex flex-col items-center justify-center text-center p-5 relative overflow-hidden"
                style={{ opacity: 0, animation: `glassIn 0.7s cubic-bezier(0.16, 1, 0.3, 1) 0.25s forwards` }}
              >
                <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent opacity-20" />
                <div className="flex items-center gap-2 mb-2 text-[var(--text-secondary)] text-xs uppercase tracking-wider font-semibold">
                  <Clock className="w-3.5 h-3.5 opacity-60" />
                  Snapshot
                </div>
                <div className="text-base font-extrabold text-[var(--text-primary)]">
                  {currentTime.toLocaleTimeString()}
                </div>
                <div className="text-[var(--text-muted)] text-xs mt-1 font-medium">
                  {currentTime.toLocaleDateString()}
                </div>
              </GlassCard>

              <ReplayStatCard
                label="Nodes"
                value={stats.totalNodes}
                sub={`${stats.online} online · ${stats.degraded} degraded`}
                icon={<Server className="w-3.5 h-3.5" />}
                delay={0.3}
              />
              <ReplayStatCard
                label="Avg Health"
                value={stats.avgHealth}
                suffix="%"
                sub="fleet-wide"
                icon={<Activity className="w-3.5 h-3.5" />}
                colorClass={healthColor(stats.avgHealth)}
                delay={0.35}
              />
              <ReplayStatCard
                label="Alerts"
                value={stats.alerts}
                sub={`${stats.critical} critical`}
                icon={<AlertCircle className="w-3.5 h-3.5" />}
                colorClass={stats.alerts > 0 ? 'var(--warning)' : 'var(--success)'}
                delay={0.4}
              />
              <ReplayStatCard
                label="Incidents"
                value={stats.incidents}
                sub={`${stats.critical} critical`}
                icon={<Blocks className="w-3.5 h-3.5" />}
                colorClass={stats.incidents > 0 ? 'var(--critical)' : 'var(--success)'}
                delay={0.45}
              />
              <ReplayStatCard
                label="Commands"
                value={stats.commands}
                sub="±5 min window"
                icon={<Terminal className="w-3.5 h-3.5" />}
                colorClass="var(--accent-blue)"
                delay={0.5}
              />
            </div>

            {/* Fleet Status */}
            <div
              className="flex items-center justify-between flex-wrap gap-3 mt-4"
              style={{ opacity: 0, animation: 'fadeIn 0.5s ease 0.55s forwards' }}
            >
              <FleetStatusBadge bucket={currentBucket} />
              <div className="text-xs text-[var(--text-muted)]">
                Granularity: {history ? `${history.granularityMinutes} min buckets` : '—'}
              </div>
            </div>

            {/* Tabs */}
            <div
              className="flex flex-wrap gap-2 mt-6 mb-4"
              style={{ opacity: 0, animation: 'fadeIn 0.6s ease 0.5s forwards' }}
            >
              {TAB_META.map((tab) => {
                const Icon = tab.icon;
                const count =
                  tab.id === 'nodes'
                    ? data.nodes.length
                    : tab.id === 'alerts'
                    ? data.alerts.length
                    : tab.id === 'incidents'
                    ? data.incidents.length
                    : data.commands.length;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-nav text-sm font-bold border transition-all ${
                      active
                        ? 'bg-[var(--bg-active)] border-[var(--accent-blue)] text-[var(--accent-blue)]'
                        : 'bg-[var(--bg-input)] border-[var(--border-input)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {tab.label}
                    <span
                      className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        active ? 'bg-[var(--accent-blue)] text-white' : 'bg-[var(--bg-card)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            <GlassCard className="min-h-[400px]" style={{ opacity: 0, animation: 'glassIn 0.7s ease 0.55s forwards' }}>
              <ReplayTabContent active={activeTab === 'nodes'}>
                <div className="flex flex-col gap-2.5">
                  {data.nodes.length === 0 && (
                    <div className="text-[var(--text-muted)] text-center py-16">No node data available for this snapshot.</div>
                  )}
                  {data.nodes.map((n) => (
                    <div
                      key={n.nodeId}
                      className={`replay-row ${changedNodeIds.has(n.nodeId) ? 'status-changed' : ''}`}
                    >
                      <div>
                        <div className="text-sm font-bold text-[var(--text-primary)]">{n.name}</div>
                        <div className="text-xs text-[var(--text-muted)]">
                          {n.role} · {n.clientType || 'unknown'} · {n.clientVersion || 'unknown'}
                        </div>
                        {n.location.country && (
                          <div className="text-xs text-[var(--text-secondary)] mt-1 flex items-center gap-1">
                            <MapPin className="w-3 h-3" />
                            {n.location.city || ''} {n.location.country}
                          </div>
                        )}
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)]">Health</div>
                        <div className="text-base font-extrabold" style={{ color: healthColor(n.healthScore) }}>
                          {n.healthScore ?? '—'}
                        </div>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)]">Block</div>
                        <div className="text-base font-extrabold text-[var(--text-primary)]">{n.blockHeight ?? '—'}</div>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)]">Peers</div>
                        <div className="text-base font-extrabold text-[var(--text-primary)]">{n.peerCount ?? '—'}</div>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)] flex items-center justify-center gap-1">
                          <Cpu className="w-3 h-3" /> CPU
                        </div>
                        <div
                          className="text-base font-extrabold"
                          style={{ color: n.cpuPercent && n.cpuPercent > 80 ? 'var(--critical)' : 'var(--text-primary)' }}
                        >
                          {n.cpuPercent ?? '—'}%
                        </div>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)] flex items-center justify-center gap-1">
                          <MemoryStick className="w-3 h-3" /> RAM
                        </div>
                        <div
                          className="text-base font-extrabold"
                          style={{ color: n.memoryPercent && n.memoryPercent > 80 ? 'var(--critical)' : 'var(--text-primary)' }}
                        >
                          {n.memoryPercent ?? '—'}%
                        </div>
                      </div>
                      <div className="text-center">
                        <div className="text-[10px] uppercase tracking-wider font-semibold text-[var(--text-secondary)] flex items-center justify-center gap-1">
                          <HardDrive className="w-3 h-3" /> Disk
                        </div>
                        <div
                          className="text-base font-extrabold"
                          style={{ color: n.diskPercent && n.diskPercent > 80 ? 'var(--critical)' : 'var(--text-primary)' }}
                        >
                          {n.diskPercent ?? '—'}%
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </ReplayTabContent>

              <ReplayTabContent active={activeTab === 'alerts'}>
                <div className="flex flex-col gap-2.5">
                  {data.alerts.length === 0 && (
                    <div className="text-[var(--text-muted)] text-center py-16">No active alerts at this snapshot.</div>
                  )}
                  {data.alerts.map((a) => {
                    const color = SEVERITY[a.severity?.toLowerCase()] || 'var(--text-muted)';
                    return (
                      <div
                        key={a.id}
                        className="p-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] transition-all hover:border-[var(--border-blue-glow)]"
                        style={{ borderLeftWidth: 4, borderLeftColor: color }}
                      >
                        <div className="flex items-center justify-between gap-3 mb-1.5 flex-wrap">
                          <div className="flex items-center gap-2.5">
                            <Activity className="w-4 h-4" style={{ color }} />
                            <span className="text-sm font-bold text-[var(--text-primary)]">{a.title}</span>
                            <StatusBadge label={a.severity} color={color} />
                          </div>
                          <span className="text-xs text-[var(--text-muted)]">{formatDate(a.createdAt)}</span>
                        </div>
                        <div className="text-sm text-[var(--text-secondary)] leading-relaxed">{a.message}</div>
                        {a.nodeName && <div className="text-xs text-[var(--text-muted)] mt-2">Node: {a.nodeName}</div>}
                      </div>
                    );
                  })}
                </div>
              </ReplayTabContent>

              <ReplayTabContent active={activeTab === 'incidents'}>
                <div className="flex flex-col gap-2.5">
                  {data.incidents.length === 0 && (
                    <div className="text-[var(--text-muted)] text-center py-16">No active incidents at this snapshot.</div>
                  )}
                  {data.incidents.map((i) => {
                    const color = SEVERITY[i.severity?.toLowerCase()] || 'var(--critical)';
                    return (
                      <div
                        key={i.id}
                        className="p-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] transition-all hover:border-[var(--border-blue-glow)]"
                        style={{ borderLeftWidth: 4, borderLeftColor: color }}
                      >
                        <div className="flex items-center justify-between gap-3 mb-1.5 flex-wrap">
                          <div className="flex items-center gap-2.5">
                            <AlertCircle className="w-4 h-4" style={{ color }} />
                            <span className="text-sm font-bold text-[var(--text-primary)]">{i.title}</span>
                            <StatusBadge label={i.severity} color={color} />
                          </div>
                          <span className="text-xs text-[var(--text-muted)]">{formatDate(i.detectedAt)}</span>
                        </div>
                        <div className="text-sm text-[var(--text-secondary)] leading-relaxed">
                          {i.description || `Type: ${i.type}`}
                        </div>
                        {i.context && Object.keys(i.context).length > 0 && (
                          <pre className="mt-3 p-3 rounded-nav bg-[var(--bg-body)] text-[var(--text-secondary)] text-xs overflow-auto border border-[var(--border-subtle)]">
                            {JSON.stringify(i.context, null, 2)}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              </ReplayTabContent>

              <ReplayTabContent active={activeTab === 'commands'}>
                <div className="flex flex-col gap-2.5">
                  {data.commands.length === 0 && (
                    <div className="text-[var(--text-muted)] text-center py-16">No commands executed around this snapshot.</div>
                  )}
                  {data.commands.map((c) => (
                    <div
                      key={c.id}
                      className="p-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] transition-all hover:border-[var(--border-blue-glow)]"
                    >
                      <div className="flex items-center justify-between gap-3 mb-1.5 flex-wrap">
                        <div className="flex items-center gap-2.5">
                          <Terminal className="w-4 h-4 text-[var(--accent-blue)]" />
                          <span className="text-sm font-bold text-[var(--text-primary)] font-mono">{c.command}</span>
                          <StatusBadge
                            label={c.status}
                            color={c.status === 'completed' ? 'var(--success)' : c.status === 'failed' ? 'var(--critical)' : 'var(--accent-blue)'}
                          />
                        </div>
                        <span className="text-xs text-[var(--text-muted)]">{formatDate(c.createdAt)}</span>
                      </div>
                      <div className="text-xs text-[var(--text-secondary)]">
                        Node: <span className="text-[var(--text-primary)] font-medium">{c.nodeName}</span> · Completed: {formatDate(c.completedAt)}
                      </div>
                      {c.errorMessage && <div className="text-[var(--critical)] text-xs mt-2">{c.errorMessage}</div>}
                    </div>
                  ))}
                </div>
              </ReplayTabContent>
            </GlassCard>
          </>
        )}
      </div>
    </div>
  );
}
