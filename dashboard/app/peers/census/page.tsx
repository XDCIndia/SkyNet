'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import PropagationHeatmap from '@/components/PropagationHeatmap';
import { SkeletonTableRows } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import { formatTimeAgo } from '@/lib/formatters';
import {
  Radar,
  CheckCircle2,
  XCircle,
  RefreshCw,
  ArrowLeft,
  Globe,
  Clock,
  Search,
  Activity,
} from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface CensusPeer {
  node_id: string;
  enode: string | null;
  ip: string;
  udp_port: number;
  tcp_port: number;
  client_version: string | null;
  source: 'bootnode' | 'snapshot' | 'crawl';
  alive: boolean;
  consecutive_misses: number;
  rtt_ms: number | null;
  first_seen: string;
  last_seen: string | null;
  last_probed: string | null;
}

interface CensusSummary {
  total: number;
  alive: number;
  alive_last_hour: number;
  unique_ips_alive: number;
  last_crawl_at: string | null;
}

interface CensusData {
  success: boolean;
  summary: CensusSummary | null;
  bySource: { source: string; total: number; alive: number }[];
  peers: CensusPeer[];
  count: number;
}

function StatusBadge({ alive }: { alive: boolean }) {
  if (alive) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[var(--success)]/10 text-[var(--success)] rounded-xl text-xs">
        <CheckCircle2 className="w-3 h-3" />
        Live
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[var(--critical)]/10 text-[var(--critical)] rounded-xl text-xs">
      <XCircle className="w-3 h-3" />
      Unreachable
    </span>
  );
}

function SourceBadge({ source }: { source: string }) {
  const color =
    source === 'bootnode'
      ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
      : source === 'snapshot'
        ? 'bg-[var(--purple)]/10 text-[var(--purple)]'
        : 'bg-[var(--bg-hover)] text-[var(--text-muted)]';
  return <span className={`px-2 py-0.5 rounded-xl text-xs ${color}`}>{source}</span>;
}

export default function PeersCensusPage() {
  const router = useRouter();
  const [data, setData] = useState<CensusData | null>(null);
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);
  const [aliveOnly, setAliveOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const fetchData = useCallback(async (alive: boolean) => {
    try {
      const res = await fetch(`/api/v1/peers/census${alive ? '?alive=true' : ''}`, { cache: 'no-store' });
      if (res.ok) {
        setData(await res.json());
      }
    } catch (err) {
      console.error('Failed to fetch census:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchData(aliveOnly);
    const interval = setInterval(() => fetchData(aliveOnly), 60000);
    return () => clearInterval(interval);
  }, [aliveOnly, fetchData]);

  const filteredPeers = useMemo(() => {
    if (!data) return [];
    if (!searchQuery) return data.peers;
    const q = searchQuery.toLowerCase();
    return data.peers.filter(
      (p) =>
        p.ip.includes(q) ||
        p.node_id.toLowerCase().includes(q) ||
        (p.client_version || '').toLowerCase().includes(q),
    );
  }, [data, searchQuery]);

  const summary = data?.summary ?? null;

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">P2P Network Census</h1>
            <p className="text-[var(--text-muted)] mt-1">
              discv4 ping/pong liveness survey of XDC mainnet endpoints
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => router.push('/peers')}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Peers
            </button>
            <button
              onClick={() => fetchData(aliveOnly)}
              className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-[var(--text-muted)]" />
            </button>
          </div>
        </div>

        {/* Summary cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="card-xdc">
            <div className="section-header mb-1">Discovered</div>
            <div className="text-2xl font-medium font-mono-nums">{summary?.total ?? '—'}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--success)]">Live</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--success)]">
              {summary?.alive ?? '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--accent-blue)]">Live Last Hour</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">
              {summary?.alive_last_hour ?? '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Last Crawl</div>
            <div className="text-sm font-medium mt-1">
              {summary?.last_crawl_at ? formatTimeAgo(summary.last_crawl_at) : 'never'}
            </div>
          </div>
        </div>

        <div className="card-xdc">
          <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[rgba(30,144,255,0.1)] flex items-center justify-center text-[var(--accent-blue)]">
                <Radar className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Census Results</h2>
                <p className="text-xs text-[var(--text-muted)]">{filteredPeers.length} endpoints</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <div className="relative">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by IP, node id, client…"
                  aria-label="Filter census peers"
                  className="bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl pl-9 pr-3 py-2 text-sm w-64 focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <label className="flex items-center gap-2 text-sm text-[var(--text-muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={aliveOnly}
                  onChange={(e) => setAliveOnly(e.target.checked)}
                  className="accent-[var(--success)]"
                />
                Live only
              </label>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px]">
              <thead>
                <tr className="border-b border-[var(--border-input)]">
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Status</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Endpoint</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Node ID</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Client</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Source</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">RTT</th>
                  <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Last Seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {showSkeleton ? (
                  <SkeletonTableRows colSpan={7} rows={8} />
                ) : loading ? null : filteredPeers.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      <EmptyState
                        icon={<Radar className={ICON_EMPTY} />}
                        title="No census data yet"
                        description="The P2P crawler worker (skynet-p2p-crawler) has not recorded any peers. Check that migration 115 is applied and the worker is running."
                      />
                    </td>
                  </tr>
                ) : (
                  filteredPeers.map((peer) => (
                    <tr key={`${peer.node_id}-${peer.ip}-${peer.udp_port}`} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-3 px-3">
                        <StatusBadge alive={peer.alive} />
                      </td>
                      <td className="py-3 px-3 text-xs font-mono">
                        {peer.ip}:{peer.udp_port}
                      </td>
                      <td className="py-3 px-3 text-xs font-mono text-[var(--text-muted)]">
                        {peer.node_id ? `${peer.node_id.slice(0, 16)}…` : '—'}
                      </td>
                      <td className="py-3 px-3 text-xs">{peer.client_version || 'Unknown'}</td>
                      <td className="py-3 px-3">
                        <SourceBadge source={peer.source} />
                      </td>
                      <td className="py-3 px-3 text-xs font-mono-nums">
                        {peer.rtt_ms !== null ? `${peer.rtt_ms}ms` : '—'}
                      </td>
                      <td className="py-3 px-3 text-xs text-[var(--text-muted)]">
                        {peer.last_seen ? (
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {formatTimeAgo(peer.last_seen)}
                          </span>
                        ) : (
                          'never'
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Source breakdown */}
        {data && data.bySource.length > 0 && (
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                <Activity className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Discovery Sources</h2>
                <p className="text-xs text-[var(--text-muted)]">Where census endpoints come from</p>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {data.bySource.map((s) => (
                <div key={s.source} className="flex items-center justify-between p-3 bg-[var(--bg-hover)] rounded-xl">
                  <span className="flex items-center gap-2 text-sm">
                    <Globe className="w-4 h-4 text-[var(--text-muted)]" />
                    {s.source}
                  </span>
                  <span className="text-sm font-mono-nums">
                    <span className="text-[var(--success)]">{s.alive}</span>
                    <span className="text-[var(--text-muted)]"> / {s.total}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* #750 — per-node seal→import latency, nodes × recent blocks */}
        <PropagationHeatmap />
      </div>
    </DashboardLayout>
  );
}
