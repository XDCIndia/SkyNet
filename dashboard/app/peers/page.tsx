'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { SkeletonTableRows, Shimmer } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import { useWebSocket } from '@/lib/hooks/useWebSocket';
import {
  computePeerQualityScore,
  isRecommendedPeer,
  RECOMMENDED_PEER_SCORE,
} from '@/lib/peer-quality';
import {
  Shield,
  ShieldAlert,
  ArrowDownLeft,
  ArrowUpRight,
  Network,
  MapPin,
  Activity,
  CheckCircle2,
  X,
  Wifi,
  RefreshCw,
  Zap,
  LayoutGrid,
  Star,
  GitFork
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
  qualityScore?: number;
}

interface BannedPeer {
  id: number;
  enode: string;
  remote_ip: string;
  reason: string;
  banned_at: string;
}

interface MatrixPeer {
  enode: string;
  name: string;
  clientVersion: string;
  protocols: string[];
  direction: 'inbound' | 'outbound';
  latencyMs: number | null;
  lastSeen: string;
}

interface MatrixNode {
  id: string;
  name: string;
  peerCount: number;
  peers: MatrixPeer[];
}

interface FleetNode {
  id: string;
  name: string;
  status?: string;
}

const DISTRIBUTION_COLORS = [
  'var(--accent-blue)',
  'var(--success)',
  'var(--purple)',
  'var(--warning)',
  'var(--cyan)',
  'var(--pink)',
];

function ScoreBadge({ score }: { score: number }) {
  let color = 'bg-[var(--critical)]/10 text-[var(--critical)]';
  if (score >= 90) color = 'bg-[var(--success)]/10 text-[var(--success)]';
  else if (score >= 70) color = 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]';
  else if (score >= 50) color = 'bg-[var(--warning)]/10 text-[var(--warning)]';
  
  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl font-mono-nums ${color}`}>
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
    <span className={`text-xs font-mono-nums ${color}`}>
      {latency}ms ({label})
    </span>
  );
}

// #105: protocol badges — every negotiated protocol (eth/62, eth/63, eth/100, …)
function ProtocolBadges({ protocols }: { protocols: string[] }) {
  if (!protocols?.length) {
    return <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs font-mono">unknown</span>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {protocols.map((proto) => (
        <span
          key={proto}
          className="px-2 py-0.5 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl text-xs font-mono"
        >
          {proto}
        </span>
      ))}
    </div>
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
  const [sortField, setSortField] = useState<keyof Peer>('qualityScore');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  // #105: connection matrix + fleet nodes (inject targets)
  const [matrix, setMatrix] = useState<MatrixNode[]>([]);
  const [matrixLoaded, setMatrixLoaded] = useState(false);
  // #883: skynet.peer_snapshots coverage disclosure — see
  // app/api/v1/peers/matrix/route.ts. Starts `true` so the loading/empty
  // states above aren't misrepresented as unmeasured before the first
  // response arrives.
  const [matrixMeasured, setMatrixMeasured] = useState(true);
  const [matrixUnmeasuredReason, setMatrixUnmeasuredReason] = useState<string | null>(null);
  const [fleetNodes, setFleetNodes] = useState<FleetNode[]>([]);
  const [injectTarget, setInjectTarget] = useState<string>('');
  const [injecting, setInjecting] = useState<string | null>(null);

  // WebSocket for live updates
  const { peers: wsPeers, connected: wsConnected } = useWebSocket();

  const fetchPeers = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/peers', { cache: 'no-store' });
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

  const fetchMatrix = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/peers/matrix', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setMatrix(data.nodes || []);
        setMatrixMeasured(data.measured !== false);
        setMatrixUnmeasuredReason(data.unmeasuredReason || null);
      }
    } catch (err) {
      console.error('Failed to fetch peer matrix:', err);
    } finally {
      setMatrixLoaded(true);
    }
  }, []);

  const fetchFleet = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/fleet', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setFleetNodes(data.nodes || []);
      }
    } catch (err) {
      console.error('Failed to fetch fleet nodes:', err);
    }
  }, []);

  useEffect(() => {
    fetchPeers();
    fetchMatrix();
    fetchFleet();
    // Auto-refresh every 10 seconds
    const interval = setInterval(() => {
      fetchPeers();
      fetchMatrix();
    }, 10000);
    return () => clearInterval(interval);
  }, [fetchPeers, fetchMatrix, fetchFleet]);

  // Default inject target: first fleet node
  useEffect(() => {
    if (!injectTarget && fleetNodes.length > 0) {
      setInjectTarget(fleetNodes[0]!.id);
    }
  }, [fleetNodes, injectTarget]);

  // Update from WebSocket
  useEffect(() => {
    if (wsPeers) {
      // WebSocket provides peer stats, trigger refresh for full data
      fetchPeers();
    }
  }, [wsPeers, fetchPeers]);

  // #105: best (lowest) latency per peer enode from recent fleet snapshots
  const latencyByEnode = useMemo(() => {
    const map = new Map<string, number>();
    for (const node of matrix) {
      for (const peer of node.peers) {
        if (!peer.enode || peer.latencyMs === null || peer.latencyMs === undefined) continue;
        const current = map.get(peer.enode);
        if (current === undefined || peer.latencyMs < current) {
          map.set(peer.enode, peer.latencyMs);
        }
      }
    }
    return map;
  }, [matrix]);

  // #105: peers enriched with snapshot latency and a 0-100 quality score
  const scoredPeers = useMemo(() => {
    return livePeers.map((peer) => {
      const latencyMs = latencyByEnode.get(peer.enode) ?? peer.latencyMs;
      return {
        ...peer,
        latencyMs,
        qualityScore: computePeerQualityScore({
          latencyMs,
          protocols: peer.protocols,
          country: peer.country,
        }),
      };
    });
  }, [livePeers, latencyByEnode]);

  const sortedPeers = useMemo(() => {
    const sorted = [...scoredPeers];
    sorted.sort((a, b) => {
      const aVal = a[sortField];
      const bVal = b[sortField];
      const comparison =
        typeof aVal === 'number' && typeof bVal === 'number'
          ? aVal - bVal
          : String(aVal ?? '').localeCompare(String(bVal ?? ''));
      return sortDirection === 'asc' ? comparison : -comparison;
    });
    return sorted;
  }, [scoredPeers, sortField, sortDirection]);

  // #105: healthy peers highlight — recommended candidates for injection
  const recommendedPeers = useMemo(() => {
    return scoredPeers
      .filter((peer) => peer.enode && isRecommendedPeer(peer))
      .sort((a, b) => (b.qualityScore ?? 0) - (a.qualityScore ?? 0));
  }, [scoredPeers]);

  // #105: protocol distribution for the stats header
  const protocolDistribution = useMemo(() => {
    const entries = Object.entries(protocols).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((sum, [, count]) => sum + count, 0);
    return { entries, total };
  }, [protocols]);

  // #105: avg peers per fleet node from the connection matrix.
  // #883: when the matrix itself is unmeasured (no agent-monitored node has
  // ever reported into skynet.peer_snapshots), every peerCount is 0 and this
  // average would compute a genuine-looking "0.0 peers/node" over data that
  // was never collected — null (rendered as "—") instead.
  const avgPeersPerNode = useMemo(() => {
    if (!matrix.length || !matrixMeasured) return null;
    const total = matrix.reduce((sum, node) => sum + node.peerCount, 0);
    return Math.round((total / matrix.length) * 10) / 10;
  }, [matrix, matrixMeasured]);

  // #105: top peers across the fleet (columns of the connection matrix)
  const matrixColumns = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const node of matrix) {
      for (const peer of node.peers) {
        if (!peer.enode) continue;
        const entry = counts.get(peer.enode) || {
          label: peer.name?.slice(0, 18) || `${peer.enode.slice(0, 10)}…`,
          count: 0,
        };
        entry.count++;
        counts.set(peer.enode, entry);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([enode, info]) => ({ enode, ...info }));
  }, [matrix]);

  const matrixAnonymous = useMemo(
    () => matrix.some((node) => node.peerCount > 0 && node.peers.length === 0),
    [matrix]
  );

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
      setSortDirection(field === 'qualityScore' ? 'desc' : 'asc');
    }
  };

  const handleBanPeer = async (peer: Peer) => {
    try {
      const res = await fetch('/api/v1/peers/ban', {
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
      const res = await fetch(`/api/v1/peers/ban?id=${peer.id}`, {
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

  // #105: one-click inject — inject a healthy peer (or all recommended) into the selected node
  const handleInject = async (enode?: string) => {
    if (!injectTarget) {
      setToast('Select a target node first');
      return;
    }
    const targetName = fleetNodes.find((n) => n.id === injectTarget)?.name || 'node';
    setInjecting(enode || '__recommended__');
    try {
      const res = await fetch('/api/v1/peers/inject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nodeId: injectTarget,
          source: 'dashboard',
          ...(enode ? { enodes: [enode] } : {}),
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setToast(
          `Injected ${data.injected} peer${data.injected === 1 ? '' : 's'} into ${data.nodeName || targetName}` +
          (data.failed ? ` (${data.failed} failed)` : '')
        );
      } else {
        setToast(data.error || 'Peer injection failed');
      }
    } catch (err) {
      console.error('Failed to inject peer:', err);
      setToast('Peer injection failed');
    } finally {
      setInjecting(null);
    }
  };

  const injectControls = (
    <div className="flex items-center gap-2">
      <label htmlFor="inject-target" className="text-xs text-[var(--text-muted)]">
        Target node
      </label>
      <select
        id="inject-target"
        value={injectTarget}
        onChange={(e) => setInjectTarget(e.target.value)}
        className="bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
      >
        {fleetNodes.length === 0 && <option value="">No nodes</option>}
        {fleetNodes.map((node) => (
          <option key={node.id} value={node.id}>
            {node.name}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <div className="section-label mb-1">peer network</div>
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
            <button
              onClick={() => router.push('/peers/intelligence')}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--purple)]/10 hover:bg-[var(--purple)]/20 text-[var(--text-primary)] rounded-xl text-sm transition-colors"
            >
              <GitFork className="w-4 h-4" />
              Intelligence
            </button>
            {wsConnected && (
              <div className="flex items-center gap-2">
                <Wifi className="w-4 h-4 text-[var(--success)]" />
                <span className="text-sm text-[var(--success)]">Live</span>
              </div>
            )}
            <button
              onClick={() => { fetchPeers(); fetchMatrix(); }}
              className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-[var(--text-muted)]" />
            </button>
          </div>
        </div>

        {/* Stats header — total peers, avg per node, direction split */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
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
            <div className="section-header mb-1">Avg / Node</div>
            <div className="text-2xl font-medium font-mono-nums">
              {avgPeersPerNode !== null ? avgPeersPerNode : '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Countries</div>
            <div className="text-2xl font-medium font-mono-nums">{geoStats.uniqueCountries}</div>
          </div>
        </div>

        {/* Stats header — protocol distribution */}
        <div className="card-xdc">
          <div className="flex items-center justify-between mb-3">
            <div className="section-header">Protocol Distribution</div>
            <span className="text-xs text-[var(--text-muted)] font-mono-nums">
              {protocolDistribution.total} peers
            </span>
          </div>
          {protocolDistribution.total === 0 ? (
            <div className="text-sm text-[var(--text-muted)]">No protocol data</div>
          ) : (
            <>
              <div
                className="flex h-2 rounded-full overflow-hidden bg-[var(--bg-hover)]"
                role="img"
                aria-label={`Protocol distribution: ${protocolDistribution.entries.map(([p, c]) => `${p} ${c}`).join(', ')}`}
              >
                {protocolDistribution.entries.map(([protocol, count], i) => (
                  <div
                    key={protocol}
                    style={{
                      width: `${(count / protocolDistribution.total) * 100}%`,
                      background: DISTRIBUTION_COLORS[i % DISTRIBUTION_COLORS.length],
                    }}
                  />
                ))}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3">
                {protocolDistribution.entries.map(([protocol, count], i) => (
                  <div key={protocol} className="flex items-center gap-1.5 text-xs">
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ background: DISTRIBUTION_COLORS[i % DISTRIBUTION_COLORS.length] }}
                    />
                    <span className="font-mono">{protocol}</span>
                    <span className="text-[var(--text-muted)] font-mono-nums">
                      {count} ({Math.round((count / protocolDistribution.total) * 100)}%)
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* #105: healthy peers highlight — recommended for injection */}
        <div className="card-xdc">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                <Star className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Recommended Peers</h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Quality score ≥ {RECOMMENDED_PEER_SCORE} — healthy candidates for one-click injection
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              {injectControls}
              <button
                onClick={() => handleInject()}
                disabled={!injectTarget || injecting !== null || recommendedPeers.length === 0}
                className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-xl text-sm transition-colors disabled:opacity-50"
                title="Inject all healthy fleet peers into the selected node"
              >
                <Zap className={`w-4 h-4 ${injecting === '__recommended__' ? 'animate-pulse' : ''}`} />
                Inject All Healthy
              </button>
            </div>
          </div>

          {showSkeleton ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {[...Array(3)].map((_, i) => (
                <Shimmer key={i} className="h-20" />
              ))}
            </div>
          ) : recommendedPeers.length === 0 ? (
            <EmptyState
              icon={<Star className={ICON_EMPTY} />}
              title="No recommended peers"
              description="No connected peers currently meet the quality bar (low latency, modern protocol). Recommended peers appear here when available."
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {recommendedPeers.slice(0, 6).map((peer) => (
                <div
                  key={peer.id}
                  className="border border-[var(--success)]/20 bg-[var(--success)]/5 rounded-xl p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium truncate max-w-[65%]">
                      {peer.name?.slice(0, 30) || 'Unknown'}
                    </span>
                    <ScoreBadge score={peer.qualityScore ?? 0} />
                  </div>
                  <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                    <span className="flex items-center gap-1">
                      <MapPin className="w-3 h-3" />
                      {peer.city || 'Unknown'}, {peer.country || 'XX'}
                    </span>
                    {peer.latencyMs !== undefined && <LatencyBadge latency={peer.latencyMs} />}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <ProtocolBadges protocols={peer.protocols} />
                    <button
                      onClick={() => handleInject(peer.enode)}
                      disabled={!injectTarget || injecting !== null}
                      aria-label={`Inject peer ${peer.name || peer.id} into selected node`}
                      className="flex items-center gap-1 px-3 py-1.5 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-xl text-xs transition-colors disabled:opacity-50"
                    >
                      <Zap className={`w-3 h-3 ${injecting === peer.enode ? 'animate-pulse' : ''}`} />
                      Inject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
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
                <option value="qualityScore-desc">Quality (high–low)</option>
                <option value="qualityScore-asc">Quality (low–high)</option>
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
                    className={`border rounded-xl p-4 space-y-2 ${
                      (peer.qualityScore ?? 0) >= RECOMMENDED_PEER_SCORE
                        ? 'border-[var(--success)]/20 bg-[var(--success)]/5'
                        : 'border-[var(--border-input)] bg-[var(--bg-hover)]'
                    }`}
                  >
                    {/* Primary identifier */}
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--text-primary)] truncate max-w-[60%]">{peer.name?.slice(0, 30) || 'Unknown'}</span>
                      <ScoreBadge score={peer.qualityScore ?? 0} />
                    </div>
                    <div className="flex items-center justify-between">
                      <div className="text-xs text-[var(--text-tertiary)] font-mono">{peer.id?.slice(0, 20)}...</div>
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
                    <div className="flex justify-between text-sm">
                      <span className="text-[var(--text-tertiary)]">Client</span>
                      <span className="text-xs">{peer.clientVersion || 'Unknown'}</span>
                    </div>
                    <div className="flex justify-between items-center text-sm">
                      <span className="text-[var(--text-tertiary)]">Protocol</span>
                      <ProtocolBadges protocols={peer.protocols} />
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
                      <span>{peer.latencyMs !== undefined ? <LatencyBadge latency={peer.latencyMs} /> : '—'}</span>
                    </div>
                    {/* Actions — 44×44px touch targets */}
                    <div className="pt-2 border-t border-[var(--border-input)] flex gap-2">
                      {(peer.qualityScore ?? 0) >= RECOMMENDED_PEER_SCORE && peer.enode && (
                        <button
                          onClick={() => handleInject(peer.enode)}
                          disabled={!injectTarget || injecting !== null}
                          aria-label={`Inject peer ${peer.name || peer.id} into selected node`}
                          className="flex-1 min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] text-sm transition-colors disabled:opacity-50"
                        >
                          <Zap className="w-4 h-4" />
                          Inject
                        </button>
                      )}
                      <button
                        onClick={() => handleBanPeer(peer)}
                        aria-label={`Ban peer ${peer.name || peer.id}`}
                        className="flex-1 min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-[var(--warning)]/10 hover:bg-[var(--warning)]/20 text-[var(--warning)] text-sm transition-colors"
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
            <div tabIndex={0} role="region" aria-label="peers table" className="hidden md:block overflow-x-auto">
              <table className="w-full min-w-[900px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Name</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Client</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Protocol</th>
                    <th
                      className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)] cursor-pointer hover:text-[var(--text-primary)] transition-colors"
                      onClick={() => handleSort('qualityScore')}
                    >
                      Quality {sortField === 'qualityScore' && (sortDirection === 'desc' ? '↓' : '↑')}
                    </th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Direction</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Location</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Latency</th>
                    <th className="text-left py-3 px-3 text-xs font-medium text-[var(--text-muted)]">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {showSkeleton ? (
                    <SkeletonTableRows colSpan={8} rows={5} />
                  ) : loading ? null : sortedPeers.length === 0 ? (
                    <tr>
                      <td colSpan={8}>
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
                      <tr
                        key={peer.id}
                        className={`hover:bg-[var(--bg-hover)] ${
                          (peer.qualityScore ?? 0) >= RECOMMENDED_PEER_SCORE ? 'bg-[var(--success)]/5' : ''
                        }`}
                      >
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-1.5">
                            <div className="text-sm font-medium">{peer.name?.slice(0, 30) || 'Unknown'}</div>
                            {(peer.qualityScore ?? 0) >= RECOMMENDED_PEER_SCORE && (
                              <Star className="w-3 h-3 text-[var(--success)]" aria-label="Recommended peer" />
                            )}
                          </div>
                          <div className="text-xs text-[var(--text-muted)] font-mono">{peer.id?.slice(0, 16)}...</div>
                        </td>
                        <td className="py-3 px-3 text-xs">{peer.clientVersion || 'Unknown'}</td>
                        <td className="py-3 px-3">
                          <ProtocolBadges protocols={peer.protocols} />
                        </td>
                        <td className="py-3 px-3">
                          <ScoreBadge score={peer.qualityScore ?? 0} />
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
                          {peer.latencyMs !== undefined ? <LatencyBadge latency={peer.latencyMs} /> : '—'}
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex gap-1">
                            {(peer.qualityScore ?? 0) >= RECOMMENDED_PEER_SCORE && peer.enode && (
                              <button
                                onClick={() => handleInject(peer.enode)}
                                disabled={!injectTarget || injecting !== null}
                                className="p-1.5 hover:bg-[var(--bg-hover)] rounded-xl disabled:opacity-50"
                                title="Inject into selected node"
                                aria-label={`Inject peer ${peer.name || peer.id} into selected node`}
                              >
                                <Zap className={`w-4 h-4 text-[var(--accent-blue)] ${injecting === peer.enode ? 'animate-pulse' : ''}`} />
                              </button>
                            )}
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

        {/* #105: connection matrix — which fleet nodes are connected to which peers */}
        <div className="section-label">connection matrix</div>
        <div className="card-xdc">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
              <LayoutGrid className={ICON_CARD} />
            </div>
            <div>
              <h2 className="text-base font-medium text-[var(--text-primary)]">Connection Matrix</h2>
              <p className="text-xs text-[var(--text-muted)]">
                Fleet node connectivity from recent peer snapshots
              </p>
            </div>
          </div>

          {matrixLoaded && !matrixMeasured && (
            <div className="mb-3 text-xs text-[var(--warning)]">
              Not measured — {matrixUnmeasuredReason || 'no agent-monitored fleet node has reported peer telemetry yet.'}
            </div>
          )}

          {!matrixLoaded ? (
            <div className="space-y-2">
              {[...Array(3)].map((_, i) => (
                <Shimmer key={i} className="h-8" />
              ))}
            </div>
          ) : matrix.length === 0 ? (
            <EmptyState
              icon={<LayoutGrid className={ICON_EMPTY} />}
              title="No fleet nodes"
              description="No active fleet nodes found. Register nodes to see the connection matrix."
            />
          ) : matrixAnonymous || matrixColumns.length === 0 ? (
            <div className="space-y-3">
              {matrixAnonymous && (
                <div className="text-sm text-[var(--text-muted)]">
                  Sign in to view peer identities in the matrix.
                </div>
              )}
              <div className="space-y-2">
                {matrix.map((node) => (
                  <div key={node.id} className="flex items-center justify-between p-2 bg-[var(--bg-hover)] rounded-xl">
                    <span className="text-sm">{node.name}</span>
                    <span className="text-sm font-mono-nums text-[var(--text-muted)]">
                      {node.peerCount} peer{node.peerCount === 1 ? '' : 's'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Node</th>
                    {matrixColumns.map((col) => (
                      <th
                        key={col.enode}
                        className="py-2 px-2 text-xs font-medium text-[var(--text-muted)] text-center"
                        title={col.enode}
                      >
                        <div className="truncate max-w-[100px] font-mono">{col.label}</div>
                      </th>
                    ))}
                    <th className="text-right py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Peers</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {matrix.map((node) => {
                    const connected = new Set(node.peers.map((p) => p.enode));
                    return (
                      <tr key={node.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-2 px-3 text-sm font-medium">{node.name}</td>
                        {matrixColumns.map((col) => (
                          <td key={col.enode} className="py-2 px-2 text-center">
                            <span
                              className={`inline-block w-2 h-2 rounded-full ${
                                connected.has(col.enode)
                                  ? 'bg-[var(--accent-blue)]'
                                  : 'bg-[var(--bg-hover)]'
                              }`}
                              title={connected.has(col.enode) ? 'Connected' : 'Not connected'}
                            />
                          </td>
                        ))}
                        <td className="py-2 px-3 text-right text-sm font-mono-nums text-[var(--text-muted)]">
                          {node.peerCount}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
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
              <div tabIndex={0} role="region" aria-label="peers table" className="hidden md:block overflow-x-auto">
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
