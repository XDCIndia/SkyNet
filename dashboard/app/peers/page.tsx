'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { SkeletonTableRows } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import { useWebSocket } from '@/lib/hooks/useWebSocket';
import {
  Globe,
  Shield,
  ShieldAlert,
  Trash2,
  ArrowDownLeft,
  ArrowUpRight,
  Network,
  MapPin,
  Activity,
  CheckCircle2,
  AlertCircle,
  X,
  Wifi,
  RefreshCw
} from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface Peer {
  id: string;
  enode: string;
  name: string;
  ip: string;
  port: number;
  country: string;
  city: string;
  lat: number;
  lon: number;
  asn: string;
  direction: 'inbound' | 'outbound';
  protocols: string[];
  clientVersion: string;
  latencyMs?: number;
}

interface BannedPeer {
  id: number;
  enode: string;
  remote_ip: string;
  reason: string;
  banned_at: string;
}

function ScoreBadge({ score }: { score: number }) {
  let color = 'bg-[var(--critical)]/10 text-[var(--critical)]';
  if (score >= 90) color = 'bg-[var(--success)]/10 text-[var(--success)]';
  else if (score >= 70) color = 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]';
  else if (score >= 50) color = 'bg-[var(--warning)]/10 text-[var(--warning)]';
  
  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl ${color}`}>
      {score}
    </span>
  );
}

function LatencyBadge({ latency }: { latency: number }) {
  let color = 'text-[var(--critical)]';
  let label = 'Poor';
  if (latency < 50) { color = 'text-[var(--success)]'; label = 'Excellent'; }
  else if (latency < 100) { color = 'text-[var(--accent-blue)]'; label = 'Good'; }
  else if (latency < 150) { color = 'text-[var(--warning)]'; label = 'Fair'; }
  
  return (
    <span className={`text-xs ${color}`}>
      {latency}ms ({label})
    </span>
  );
}

export default function PeersPage() {
  const router = useRouter();
  const [livePeers, setLivePeers] = useState<Peer[]>([]);
  const [bannedPeers, setBannedPeers] = useState<BannedPeer[]>([]);
  const [countries, setCountries] = useState<Record<string, { name: string; count: number }>>({});
  const [protocols, setProtocols] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);
  const [toast, setToast] = useState<string | null>(null);
  const [sortField, setSortField] = useState<keyof Peer>('name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  // WebSocket for live updates
  const { peers: wsPeers, connected: wsConnected } = useWebSocket();

  const fetchPeers = useCallback(async () => {
    try {
      const res = await fetch('/api/peers', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setLivePeers(data.live?.peers || []);
        setBannedPeers(data.banned || []);
        setCountries(data.live?.countries || {});
        setProtocols(data.live?.protocols || {});
      }
    } catch (err) {
      console.error('Failed to fetch peers:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchPeers();
    // Auto-refresh every 10 seconds
    const interval = setInterval(fetchPeers, 10000);
    return () => clearInterval(interval);
  }, [fetchPeers]);

  // Update from WebSocket
  useEffect(() => {
    if (wsPeers) {
      // WebSocket provides peer stats, trigger refresh for full data
      fetchPeers();
    }
  }, [wsPeers, fetchPeers]);

  const sortedPeers = useMemo(() => {
    const sorted = [...livePeers];
    sorted.sort((a, b) => {
      const aVal = String(a[sortField] ?? '');
      const bVal = String(b[sortField] ?? '');
      const comparison = aVal.localeCompare(bVal);
      return sortDirection === 'asc' ? comparison : -comparison;
    });
    return sorted;
  }, [livePeers, sortField, sortDirection]);

  const geoStats = useMemo(() => {
    const countryCount = Object.keys(countries).length;
    const byContinent: Record<string, number> = {};
    
    // Simple continent mapping based on country codes
    const continentMap: Record<string, string> = {
      US: 'North America', CA: 'North America', MX: 'North America',
      DE: 'Europe', GB: 'Europe', FR: 'Europe', NL: 'Europe', IT: 'Europe', ES: 'Europe',
      SG: 'Asia', JP: 'Asia', KR: 'Asia', IN: 'Asia', CN: 'Asia', HK: 'Asia',
      AU: 'Oceania', NZ: 'Oceania',
      BR: 'South America', AR: 'South America',
    };

    for (const [code, info] of Object.entries(countries)) {
      const continent = continentMap[code] || 'Other';
      byContinent[continent] = (byContinent[continent] || 0) + info.count;
    }

    return {
      uniqueCountries: countryCount,
      byContinent,
      score: Math.min(100, countryCount * 10 + Object.keys(byContinent).length * 15),
    };
  }, [countries]);

  const handleSort = (field: keyof Peer) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const handleBanPeer = async (peer: Peer) => {
    try {
      const res = await fetch('/api/peers/ban', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enode: peer.enode,
          ip: peer.ip,
          reason: 'Manual ban from dashboard',
        }),
      });

      if (res.ok) {
        setToast(`Banned peer ${peer.name.slice(0, 20)}...`);
        fetchPeers();
      }
    } catch (err) {
      console.error('Failed to ban peer:', err);
    }
  };

  const handleUnban = async (peer: BannedPeer) => {
    try {
      const res = await fetch(`/api/peers/ban?id=${peer.id}`, {
        method: 'DELETE',
      });

      if (res.ok) {
        setToast(`Unbanned peer`);
        fetchPeers();
      }
    } catch (err) {
      console.error('Failed to unban peer:', err);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Peers & Network</h1>
            <p className="text-[var(--text-muted)] mt-1">Manage peer connections and network topology</p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => router.push('/peers/healthy')}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-xl text-sm transition-colors"
            >
              <CheckCircle2 className="w-4 h-4" />
              Healthy Peers
            </button>
            <button
              onClick={() => router.push('/peers/census')}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-xl text-sm transition-colors"
            >
              <Network className="w-4 h-4" />
              Census
            </button>
            {wsConnected && (
              <div className="flex items-center gap-2">
                <Wifi className="w-4 h-4 text-[var(--success)]" />
                <span className="text-sm text-[var(--success)]">Live</span>
              </div>
            )}
            <button
              onClick={fetchPeers}
              className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-[var(--text-muted)]" />
            </button>
          </div>
        </div>

        {/* Quick Stats */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="card-xdc">
            <div className="section-header mb-1">Total Peers</div>
            <div className="text-2xl font-medium font-mono-nums">{livePeers.length}</div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--success)]">Inbound</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--success)]">
              {livePeers.filter(p => p.direction === 'inbound').length}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--accent-blue)]">Outbound</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">
              {livePeers.filter(p => p.direction === 'outbound').length}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Countries</div>
            <div className="text-2xl font-medium font-mono-nums">{geoStats.uniqueCountries}</div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[rgba(30,144,255,0.1)] flex items-center justify-center text-[var(--accent-blue)]">
                <Network className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Peer Management</h2>
                <p className="text-xs text-[var(--text-muted)]">{livePeers.length} connected peers</p>
              </div>
            </div>
            
            {/* Mobile sort control */}
            <div className="md:hidden mb-3">
              <select
                value={`${sortField}-${sortDirection}`}
                onChange={(e) => {
                  const parts = e.target.value.split('-');
                  const dir = parts.pop() as 'asc' | 'desc';
                  const field = parts.join('-') as keyof Peer;
                  setSortField(field);
                  setSortDirection(dir);
                }}
                aria-label="Sort peers"
                className="w-full bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
              >
                <option value="name-asc">Name A–Z</option>
                <option value="name-desc">Name Z–A</option>
                <option value="country-asc">Country A–Z</option>
                <option value="latencyMs-asc">Latency (low–high)</option>
                <option value="latencyMs-desc">Latency (high–low)</option>
                <option value="direction-asc">Direction</option>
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
              ) : sortedPeers.length === 0 ? (
                <EmptyState
                  icon={<Network className={ICON_EMPTY} />}
                  title="No peers connected"
                  description="Your node has no active peer connections. Check that your node is running and reachable on its P2P port."
                  action={{ label: 'View healthy peers', href: '/peers/healthy' }}
                />
              ) : (
                sortedPeers.map((peer) => (
                  <div
                    key={peer.id}
                    role="group"
                    aria-label={peer.name || peer.id}
                    className="border border-[var(--border-input)] rounded-xl p-4 space-y-2 bg-[var(--bg-hover)]"
                  >
                    {/* Primary identifier */}
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--text-primary)] truncate max-w-[60%]">{peer.name?.slice(0, 30) || 'Unknown'}</span>
                      {peer.direction === 'inbound' ? (
                        <span className="flex items-center gap-1 text-xs text-[var(--success)]">
                          <ArrowDownLeft className="w-3 h-3" /> Inbound
                        </span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs text-[var(--accent-blue)]">
                          <ArrowUpRight className="w-3 h-3" /> Outbound
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-[var(--text-tertiary)] font-mono">{peer.id?.slice(0, 20)}...</div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Client</span>
                      <span className="text-xs">{peer.clientVersion || 'Unknown'}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Protocol</span>
                      <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">{peer.protocols?.[0] || 'eth/68'}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Location</span>
                      <span className="flex items-center gap-1 text-xs">
                        <MapPin className="w-3 h-3 text-[var(--text-tertiary)]" />
                        {peer.city || 'Unknown'}, {peer.country || 'XX'}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Latency</span>
                      <span>{peer.latencyMs ? <LatencyBadge latency={peer.latencyMs} /> : '—'}</span>
                    </div>
                    {/* Action — 44×44px touch target */}
                    <div className="pt-2 border-t border-[var(--border-input)]">
                      <button
                        onClick={() => handleBanPeer(peer)}
                        aria-label={`Ban peer ${peer.name || peer.id}`}
                        className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--warning)]/10 hover:bg-[var(--warning)]/20 text-[var(--warning)] text-sm transition-colors"
                      >
                        <ShieldAlert className="w-4 h-4" />
                        Ban Peer
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Desktop table — hidden below md */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[900px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Name</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Client</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Protocol</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Direction</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Location</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Latency</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {showSkeleton ? (
                    <SkeletonTableRows colSpan={7} rows={5} />
                  ) : loading ? null : sortedPeers.length === 0 ? (
                    <tr>
                      <td colSpan={7}>
                        <EmptyState
                          icon={<Network className={ICON_EMPTY} />}
                          title="No peers connected"
                          description="Your node has no active peer connections. Check that your node is running and reachable on its P2P port."
                          action={{ label: 'View healthy peers', href: '/peers/healthy' }}
                        />
                      </td>
                    </tr>
                  ) : (
                    sortedPeers.map((peer) => (
                      <tr key={peer.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-3 px-3">
                          <div className="text-sm font-medium">{peer.name?.slice(0, 30) || 'Unknown'}</div>
                          <div className="text-xs text-[var(--text-muted)] font-mono">{peer.id?.slice(0, 16)}...</div>
                        </td>
                        <td className="py-3 px-3 text-xs">{peer.clientVersion || 'Unknown'}</td>
                        <td className="py-3 px-3">
                          <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs">{peer.protocols?.[0] || 'eth/68'}</span>
                        </td>
                        <td className="py-3 px-3">
                          {peer.direction === 'inbound' ? (
                            <span className="flex items-center gap-1 text-xs text-[var(--success)]">
                              <ArrowDownLeft className="w-3 h-3" /> In
                            </span>
                          ) : (
                            <span className="flex items-center gap-1 text-xs text-[var(--accent-blue)]">
                              <ArrowUpRight className="w-3 h-3" /> Out
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-xs">
                          <div className="flex items-center gap-1">
                            <MapPin className="w-3 h-3 text-[var(--text-muted)]" />
                            {peer.city || 'Unknown'}, {peer.country || 'XX'}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-xs">
                          {peer.latencyMs ? <LatencyBadge latency={peer.latencyMs} /> : '—'}
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex gap-1">
                            <button
                              onClick={() => handleBanPeer(peer)}
                              className="p-1.5 hover:bg-[var(--bg-hover)] rounded-xl"
                              title="Ban"
                            >
                              <ShieldAlert className="w-4 h-4 text-[var(--warning)]" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="space-y-4">
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                  <MapPin className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Geo Diversity</h2>
                  <p className="text-xs text-[var(--text-muted)]">Network decentralization</p>
                </div>
              </div>
              
              <div className="text-center mb-4">
                <div className="text-2xl font-medium font-mono-nums" style={{ 
                  color: geoStats.score >= 80 ? 'var(--success)' : geoStats.score >= 50 ? 'var(--warning)' : 'var(--critical)' 
                }}>
                  {geoStats.score}
                </div>
                <div className="text-xs text-[var(--text-muted)]">Diversity Score</div>
              </div>
              
              <div className="space-y-3">
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--text-muted)]">Countries</span>
                  <span>{geoStats.uniqueCountries}</span>
                </div>
              </div>
              
              <div className="mt-4 pt-4 border-t border-[var(--border-input)]">
                <div className="text-xs font-medium mb-2">Distribution</div>
                {Object.entries(geoStats.byContinent).map(([continent, count]) => (
                  <div key={continent} className="flex items-center justify-between text-sm mb-1">
                    <span className="text-[var(--text-muted)]">{continent}</span>
                    <span>{count}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(139,92,246,0.1)] flex items-center justify-center text-[var(--purple)]">
                  <Activity className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Protocol Matrix</h2>
                  <p className="text-xs text-[var(--text-muted)]">Active protocol versions</p>
                </div>
              </div>
              
              <div className="space-y-2">
                {Object.keys(protocols).length === 0 ? (
                  <div className="text-sm text-[var(--text-muted)]">No protocol data</div>
                ) : (
                  Object.entries(protocols).map(([protocol, count]) => (
                    <div key={protocol} className="flex items-center justify-between p-2 bg-[var(--bg-hover)] rounded-xl">
                      <span className="text-sm font-mono">{protocol}</span>
                      <span className="text-sm font-mono-nums text-[var(--success)]">{count} peers</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="card-xdc">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-[rgba(239,68,68,0.1)] flex items-center justify-center text-[var(--critical)]">
              <ShieldAlert className={ICON_CARD} />
            </div>
            <div>
              <h2 className="text-base font-medium text-[var(--text-primary)]">Banned Peers</h2>
              <p className="text-xs text-[var(--text-muted)]">{bannedPeers.length} banned addresses</p>
            </div>
          </div>
          
          {bannedPeers.length === 0 ? (
            <EmptyState
              icon={<Shield className={`${ICON_EMPTY} text-[var(--success)]`} />}
              title="No banned peers"
              description="No peers have been banned. Ban a peer from the table above if it exhibits malicious or disruptive behaviour."
            />
          ) : (
            <>
              {/* Mobile card stack — hidden at md+ */}
              <div className="md:hidden space-y-3">
                {bannedPeers.map((peer) => (
                  <div
                    key={peer.id}
                    role="group"
                    aria-label={`Banned peer ${peer.remote_ip}`}
                    className="border border-[var(--border-input)] rounded-xl p-4 space-y-2 bg-[var(--bg-hover)]"
                  >
                    <div className="font-mono text-xs text-[var(--text-primary)] break-all">
                      {peer.enode.slice(0, 40)}...
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">IP</span>
                      <span className="font-mono text-xs">{peer.remote_ip}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Reason</span>
                      <span className="text-xs">{peer.reason}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Banned</span>
                      <span className="text-xs text-[var(--text-tertiary)]">{new Date(peer.banned_at).toLocaleDateString()}</span>
                    </div>
                    <div className="pt-2 border-t border-[var(--border-input)]">
                      <button
                        onClick={() => handleUnban(peer)}
                        aria-label={`Unban peer ${peer.remote_ip}`}
                        className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-sm transition-colors"
                      >
                        <Shield className="w-4 h-4 text-[var(--success)]" />
                        Unban
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table — hidden below md */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-[var(--border-input)]">
                      <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Enode</th>
                      <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Reason</th>
                      <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Banned Date</th>
                      <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-muted)]">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {bannedPeers.map((peer) => (
                      <tr key={peer.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-3 px-4 text-sm font-mono truncate max-w-[200px]">
                          {peer.enode.slice(0, 40)}...
                        </td>
                        <td className="py-3 px-4 text-sm">{peer.reason}</td>
                        <td className="py-3 px-4 text-sm text-[var(--text-muted)]">
                          {new Date(peer.banned_at).toLocaleDateString()}
                        </td>
                        <td className="py-3 px-4">
                          <button
                            onClick={() => handleUnban(peer)}
                            className="px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-xs transition-colors"
                          >
                            Unban
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
      
      {/* Toast */}
      {toast && (
        <div className="fixed bottom-24 right-6 bg-[var(--bg-card)] border border-[var(--border-input)] rounded-xl px-4 py-3 shadow-lg z-50 flex items-center gap-3 animate-fade-in">
          <CheckCircle2 className="w-5 h-5 text-[var(--success)]" />
          <span className="text-sm">{toast}</span>
          <button onClick={() => setToast(null)} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </DashboardLayout>
  );
}
