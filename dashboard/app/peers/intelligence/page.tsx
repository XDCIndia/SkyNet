'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import DashboardLayout from '@/components/DashboardLayout';
import { Shimmer } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import {
  ArrowLeft,
  Network,
  MapPin,
  Activity,
  ShieldAlert,
  RefreshCw,
  GitFork,
  Star,
} from 'lucide-react';
import { EmptyState } from '@/components/ui';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface GraphNode {
  id: string;
  kind: 'fleet' | 'peer';
  label: string;
  qualityScore?: number;
  country?: string | null;
}

interface GraphEdge {
  from: string;
  to: string;
  direction: string;
  latencyMs: number | null;
  qualityScore: number;
}

interface PeerIntelligenceRow {
  enode: string;
  name: string;
  clientVersion: string;
  country: string | null;
  city: string | null;
  qualityScore: number;
  connectedNodes: number;
  avgLatencyMs: number | null;
  latencyStddevMs: number | null;
  unstable: boolean;
  unstableReasons: string[];
}

interface GeoConcentration {
  uniqueCountries: number;
  totalPeers: number;
  hhi: number;
  topCountry: string | null;
  topCountryShare: number;
  // #883: null (not a fabricated 'low') when there were zero peers to
  // measure a distribution over — see lib/peer-intelligence.ts.
  level: 'low' | 'moderate' | 'high' | null;
  measured: boolean;
  unmeasuredReason?: string;
  byCountry: { country: string; count: number; share: number }[];
}

interface IsolationRisk {
  nodeId: string;
  nodeName: string;
  peerCount: number;
  level: 'high' | 'medium' | 'low';
  reasons: string[];
}

interface IntelligenceResponse {
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
  peers: PeerIntelligenceRow[];
  geo: GeoConcentration;
  isolation: IsolationRisk[];
  summary: {
    fleetNodes: number;
    uniquePeers: number;
    connections: number;
    avgQuality: number | null;
    unstablePeers: number;
    isolationRisks: number;
  };
  // #883: whole-response coverage disclosure — see app/api/v1/peers/intelligence/route.ts.
  measured: boolean;
  unmeasuredReason?: string;
  timestamp: string;
}

function qualityColor(score: number): string {
  if (score >= 90) return 'var(--success)';
  if (score >= 70) return 'var(--accent-blue)';
  if (score >= 50) return 'var(--warning)';
  return 'var(--critical)';
}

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

const RISK_COLORS: Record<IsolationRisk['level'], string> = {
  high: 'text-[var(--critical)]',
  medium: 'text-[var(--warning)]',
  low: 'text-[var(--accent-blue)]',
};

/** Deterministic two-ring layout: fleet nodes inner ring, peers outer ring. */
function layoutGraph(nodes: GraphNode[], width: number, height: number) {
  const fleet = nodes.filter((n) => n.kind === 'fleet');
  const peers = nodes.filter((n) => n.kind === 'peer');
  const cx = width / 2;
  const cy = height / 2;
  const positions = new Map<string, { x: number; y: number }>();

  fleet.forEach((node, i) => {
    const angle = (2 * Math.PI * i) / Math.max(fleet.length, 1) - Math.PI / 2;
    positions.set(node.id, {
      x: cx + Math.cos(angle) * width * 0.16,
      y: cy + Math.sin(angle) * height * 0.16,
    });
  });

  peers.forEach((node, i) => {
    const angle = (2 * Math.PI * i) / Math.max(peers.length, 1) - Math.PI / 2;
    positions.set(node.id, {
      x: cx + Math.cos(angle) * width * 0.42,
      y: cy + Math.sin(angle) * height * 0.42,
    });
  });

  return positions;
}

export default function PeerIntelligencePage() {
  const router = useRouter();
  const [data, setData] = useState<IntelligenceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);

  const fetchIntelligence = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/peers/intelligence', { cache: 'no-store' });
      if (res.ok) {
        setData(await res.json());
      }
    } catch (err) {
      console.error('Failed to fetch peer intelligence:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchIntelligence();
    const interval = setInterval(fetchIntelligence, 30000);
    return () => clearInterval(interval);
  }, [fetchIntelligence]);

  const GRAPH_WIDTH = 800;
  const GRAPH_HEIGHT = 520;

  const positions = useMemo(
    () => (data ? layoutGraph(data.graph.nodes, GRAPH_WIDTH, GRAPH_HEIGHT) : new Map()),
    [data]
  );

  const nodeById = useMemo(
    () => new Map((data?.graph.nodes || []).map((n) => [n.id, n])),
    [data]
  );

  const unstablePeers = useMemo(
    () => (data?.peers || []).filter((p) => p.unstable),
    [data]
  );

  const geoLevelColor = data?.geo.level
    ? data.geo.level === 'low'
      ? 'var(--success)'
      : data.geo.level === 'moderate'
        ? 'var(--warning)'
        : 'var(--critical)'
    : 'var(--text-muted)';

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <div className="section-label mb-1">peer network</div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Peer Intelligence</h1>
            <p className="text-[var(--text-muted)] mt-1">
              Topology, quality and stability of the peer graph
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => router.push('/peers')}
              className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-muted)] rounded-xl text-sm transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Peers
            </button>
            <button
              onClick={fetchIntelligence}
              className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-[var(--text-muted)]" />
            </button>
          </div>
        </div>

        {/* Summary cards */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div className="card-xdc">
            <div className="section-header mb-1">Unique Peers</div>
            <div className="text-2xl font-medium font-mono-nums">
              {data ? data.summary.uniquePeers : '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Connections</div>
            <div className="text-2xl font-medium font-mono-nums">
              {data ? data.summary.connections : '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1">Avg Quality</div>
            <div className="text-2xl font-medium font-mono-nums">
              {data?.summary.avgQuality ?? '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--warning)]">Unstable Peers</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--warning)]">
              {data ? data.summary.unstablePeers : '—'}
            </div>
          </div>
          <div className="card-xdc">
            <div className="section-header mb-1 text-[var(--critical)]">Isolation Risks</div>
            <div className="text-2xl font-medium font-mono-nums text-[var(--critical)]">
              {data ? data.summary.isolationRisks : '—'}
            </div>
          </div>
        </div>

        {/* Connected-node graph */}
        <div className="card-xdc">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-[var(--bg-active)] flex items-center justify-center text-[var(--accent-blue)]">
              <GitFork className={ICON_CARD} />
            </div>
            <div>
              <h2 className="text-base font-medium text-[var(--text-primary)]">Topology Graph</h2>
              <p className="text-xs text-[var(--text-muted)]">
                Fleet nodes (inner ring) and their connected peers, edges colored by quality
              </p>
            </div>
          </div>

          {showSkeleton ? (
            <Shimmer className="h-80" />
          ) : !data || data.graph.nodes.length === 0 ? (
            <EmptyState
              icon={<Network className={ICON_EMPTY} />}
              title="No topology data"
              description="No peer snapshots recorded in the last 30 minutes. Topology appears once fleet nodes report their peers."
            />
          ) : (
            <>
              <svg
                viewBox={`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`}
                className="w-full h-auto"
                role="img"
                aria-label={`Peer topology graph: ${data.summary.fleetNodes} fleet nodes, ${data.summary.uniquePeers} peers, ${data.summary.connections} connections`}
              >
                {data.graph.edges.map((edge) => {
                  const from = positions.get(edge.from);
                  const to = positions.get(edge.to);
                  if (!from || !to) return null;
                  return (
                    <line
                      key={`${edge.from}→${edge.to}`}
                      x1={from.x}
                      y1={from.y}
                      x2={to.x}
                      y2={to.y}
                      stroke={qualityColor(edge.qualityScore)}
                      strokeOpacity={0.35}
                      strokeWidth={1.5}
                    >
                      <title>
                        {`${nodeById.get(edge.from)?.label} ↔ ${nodeById.get(edge.to)?.label}` +
                          (edge.latencyMs !== null ? ` — ${edge.latencyMs}ms` : '')}
                      </title>
                    </line>
                  );
                })}
                {data.graph.nodes.map((node) => {
                  const pos = positions.get(node.id);
                  if (!pos) return null;
                  const isFleet = node.kind === 'fleet';
                  return (
                    <g key={node.id}>
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r={isFleet ? 10 : 6}
                        fill={
                          isFleet
                            ? 'var(--accent-blue)'
                            : qualityColor(node.qualityScore ?? 0)
                        }
                        fillOpacity={isFleet ? 1 : 0.85}
                        stroke="var(--bg-card)"
                        strokeWidth={2}
                      >
                        <title>
                          {isFleet
                            ? `Fleet node: ${node.label}`
                            : `${node.label} — quality ${node.qualityScore ?? '—'}` +
                              (node.country ? ` — ${node.country}` : '')}
                        </title>
                      </circle>
                      {isFleet && (
                        <text
                          x={pos.x}
                          y={pos.y + 22}
                          textAnchor="middle"
                          className="fill-[var(--text-muted)]"
                          fontSize={11}
                        >
                          {node.label.slice(0, 16)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-xs text-[var(--text-muted)]">
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--accent-blue)' }} />
                  Fleet node
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--success)' }} />
                  Quality ≥ 90
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--accent-blue)' }} />
                  ≥ 70
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--warning)' }} />
                  ≥ 50
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ background: 'var(--critical)' }} />
                  &lt; 50
                </span>
              </div>
            </>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Unstable peers */}
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[rgba(245,158,11,0.1)] flex items-center justify-center text-[var(--warning)]">
                <Activity className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Unstable Peers</h2>
                <p className="text-xs text-[var(--text-muted)]">
                  High latency jitter or chronically slow over the last 24h
                </p>
              </div>
            </div>

            {showSkeleton ? (
              <div className="space-y-2">
                {[...Array(3)].map((_, i) => (
                  <Shimmer key={i} className="h-10" />
                ))}
              </div>
            ) : unstablePeers.length === 0 ? (
              <EmptyState
                icon={<Activity className={ICON_EMPTY} />}
                title="No unstable peers"
                description="All connected peers show stable latency over the last 24 hours."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px]">
                  <thead>
                    <tr className="border-b border-[var(--border-input)]">
                      <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Peer</th>
                      <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Quality</th>
                      <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Location</th>
                      <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Avg Latency</th>
                      <th className="text-left py-2 px-3 text-xs font-medium text-[var(--text-muted)]">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {unstablePeers.map((peer) => (
                      <tr key={peer.enode} className="hover:bg-[var(--bg-hover)]">
                        <td className="py-2 px-3">
                          <div className="text-sm font-medium">{peer.name.slice(0, 28)}</div>
                          <div className="text-xs text-[var(--text-muted)] font-mono">
                            {peer.enode.slice(0, 16)}…
                          </div>
                        </td>
                        <td className="py-2 px-3">
                          <ScoreBadge score={peer.qualityScore} />
                        </td>
                        <td className="py-2 px-3 text-xs">
                          {peer.city || 'Unknown'}, {peer.country || 'XX'}
                        </td>
                        <td className="py-2 px-3 text-xs font-mono-nums">
                          {peer.avgLatencyMs !== null ? `${Math.round(peer.avgLatencyMs)}ms` : '—'}
                        </td>
                        <td className="py-2 px-3 text-xs text-[var(--warning)]">
                          {peer.unstableReasons.join('; ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="space-y-4">
            {/* Geographic concentration */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                  <MapPin className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Geo Concentration</h2>
                  <p className="text-xs text-[var(--text-muted)]">Herfindahl index over peer countries</p>
                </div>
              </div>

              {!data ? (
                <Shimmer className="h-16" />
              ) : !data.geo.measured ? (
                <EmptyState
                  icon={<MapPin className={ICON_EMPTY} />}
                  title="Not measured"
                  description={
                    data.geo.unmeasuredReason ||
                    'No peers reported to compute a geographic concentration over.'
                  }
                />
              ) : (
                <>
                  <div className="text-center mb-4">
                    <div
                      className="text-2xl font-medium font-mono-nums"
                      style={{ color: geoLevelColor }}
                    >
                      {data.geo.hhi.toFixed(3)}
                    </div>
                    <div className="text-xs text-[var(--text-muted)]">
                      HHI — {data.geo.level} concentration
                    </div>
                  </div>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">Countries</span>
                      <span className="font-mono-nums">{data.geo.uniqueCountries}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">Top country</span>
                      <span>
                        {data.geo.topCountry ?? '—'}{' '}
                        <span className="text-[var(--text-muted)] font-mono-nums">
                          ({Math.round(data.geo.topCountryShare * 100)}%)
                        </span>
                      </span>
                    </div>
                  </div>
                  {data.geo.byCountry.length > 0 && (
                    <div className="mt-4 pt-4 border-t border-[var(--border-input)] space-y-1">
                      {data.geo.byCountry.slice(0, 5).map((entry) => (
                        <div key={entry.country} className="flex items-center gap-2 text-xs">
                          <span className="w-8 font-mono">{entry.country}</span>
                          <div className="flex-1 h-1.5 rounded-full bg-[var(--bg-hover)] overflow-hidden">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${entry.share * 100}%`,
                                background: 'var(--accent-blue)',
                              }}
                            />
                          </div>
                          <span className="text-[var(--text-muted)] font-mono-nums">
                            {entry.count}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Isolation risk */}
            <div className="card-xdc">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-xl bg-[rgba(239,68,68,0.1)] flex items-center justify-center text-[var(--critical)]">
                  <ShieldAlert className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Isolation Risk</h2>
                  <p className="text-xs text-[var(--text-muted)]">Nodes at risk of eclipse / isolation</p>
                </div>
              </div>

              {showSkeleton ? (
                <Shimmer className="h-16" />
              ) : !data || data.isolation.length === 0 ? (
                <EmptyState
                  icon={<Star className={ICON_EMPTY} />}
                  title="No isolation risks"
                  description="Every fleet node has a healthy, diverse peer set."
                />
              ) : (
                <div className="space-y-2">
                  {data.isolation.map((risk) => (
                    <div
                      key={risk.nodeId}
                      className="p-3 bg-[var(--bg-hover)] rounded-xl space-y-1"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-medium">{risk.nodeName}</span>
                        <span className={`text-xs font-medium capitalize ${RISK_COLORS[risk.level]}`}>
                          {risk.level}
                        </span>
                      </div>
                      <div className="text-xs text-[var(--text-muted)]">
                        {risk.reasons.join('; ')}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
