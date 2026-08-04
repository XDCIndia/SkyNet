/**
 * Peer Intelligence Graph (Issue #414).
 *
 * Derives peer-topology intelligence from the peer snapshots the dashboard
 * already collects:
 * - connected-node graph (fleet nodes ↔ peers)
 * - peer quality scores (reuses the Issue #105 scorer)
 * - unstable peer detection (latency volatility / chronic high latency)
 * - geographic concentration (Herfindahl index over peer countries)
 * - isolation risk detection (fleet nodes with too few / one-sided /
 *   geographically uniform peer sets)
 *
 * Pure functions so they can be unit-tested without rendering the page.
 */

import { computePeerQualityScore } from './peer-quality';

/** Peers with latency jitter at/above this are flagged unstable. */
export const UNSTABLE_LATENCY_STDDEV_MS = 100;
/** Peers whose average latency is chronically at/above this are unstable. */
export const UNSTABLE_AVG_LATENCY_MS = 400;
/** Fleet nodes with fewer connected peers than this are isolation risks. */
export const MIN_HEALTHY_PEER_COUNT = 3;

export interface PeerSnapshotInput {
  nodeId: string;
  nodeName: string;
  enode: string;
  name: string;
  clientVersion?: string;
  protocols?: string[];
  direction?: 'inbound' | 'outbound' | string;
  latencyMs?: number | null;
  country?: string | null;
  city?: string | null;
}

/** 24h observation history for one peer enode. */
export interface PeerHistoryInput {
  enode: string;
  /** Number of snapshot observations in the window. */
  snapshots: number;
  /** Distinct fleet nodes that observed this peer. */
  nodes: number;
  avgLatencyMs: number | null;
  latencyStddevMs: number | null;
}

export interface GraphNode {
  id: string;
  kind: 'fleet' | 'peer';
  label: string;
  qualityScore?: number;
  country?: string | null;
}

export interface GraphEdge {
  /** Fleet node id. */
  from: string;
  /** Peer enode. */
  to: string;
  direction: string;
  latencyMs: number | null;
  qualityScore: number;
}

export interface PeerGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface PeerIntelligence {
  enode: string;
  name: string;
  clientVersion: string;
  country: string | null;
  city: string | null;
  qualityScore: number;
  /** Distinct fleet nodes currently connected to this peer. */
  connectedNodes: number;
  avgLatencyMs: number | null;
  latencyStddevMs: number | null;
  unstable: boolean;
  unstableReasons: string[];
}

export type ConcentrationLevel = 'low' | 'moderate' | 'high';

export interface GeoConcentration {
  uniqueCountries: number;
  totalPeers: number;
  /** Herfindahl–Hirschman index over country shares (0–1). */
  hhi: number;
  topCountry: string | null;
  topCountryShare: number;
  /**
   * #883: `hhi` over zero peers is `0`, which used to fall through the
   * `else` branch below into `level: 'low'` — a confident "well
   * distributed, low concentration risk" verdict computed from no data at
   * all. `level` is `null` (not a synthesized 'low', and not a fourth
   * 'unknown' string in this union — callers should gate on `measured`
   * instead of widening the enum) whenever `measured` is false; a careless
   * consumer that reads `level` without checking `measured` first gets
   * `null`, not a value that renders as healthy.
   */
  level: ConcentrationLevel | null;
  /** False when there were zero peers to compute a distribution over. */
  measured: boolean;
  byCountry: { country: string; count: number; share: number }[];
}

export type IsolationRiskLevel = 'high' | 'medium' | 'low';

export interface IsolationRisk {
  nodeId: string;
  nodeName: string;
  peerCount: number;
  level: IsolationRiskLevel;
  reasons: string[];
}

/**
 * Build the connected-node graph: one node per fleet node and per unique
 * peer, one edge per (fleet node, peer) connection.
 */
export function buildPeerGraph(snapshots: PeerSnapshotInput[]): PeerGraph {
  const fleetNodes = new Map<string, GraphNode>();
  const peerNodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const seenEdges = new Set<string>();

  for (const snap of snapshots) {
    if (!snap.enode) continue;

    if (!fleetNodes.has(snap.nodeId)) {
      fleetNodes.set(snap.nodeId, {
        id: snap.nodeId,
        kind: 'fleet',
        label: snap.nodeName || snap.nodeId,
      });
    }

    const qualityScore = computePeerQualityScore({
      latencyMs: snap.latencyMs,
      protocols: snap.protocols,
      country: snap.country,
    });

    if (!peerNodes.has(snap.enode)) {
      peerNodes.set(snap.enode, {
        id: snap.enode,
        kind: 'peer',
        label: snap.name || snap.enode.slice(0, 12),
        qualityScore,
        country: snap.country ?? null,
      });
    } else {
      // Keep the best-known quality score for the peer vertex.
      const existing = peerNodes.get(snap.enode)!;
      existing.qualityScore = Math.max(existing.qualityScore ?? 0, qualityScore);
    }

    const edgeKey = `${snap.nodeId}→${snap.enode}`;
    if (!seenEdges.has(edgeKey)) {
      seenEdges.add(edgeKey);
      edges.push({
        from: snap.nodeId,
        to: snap.enode,
        direction: snap.direction || 'outbound',
        latencyMs: snap.latencyMs ?? null,
        qualityScore,
      });
    }
  }

  return {
    nodes: [...fleetNodes.values(), ...peerNodes.values()],
    edges,
  };
}

/**
 * Compute per-peer intelligence: quality score, reach (how many fleet nodes
 * see the peer) and stability from its 24h latency history.
 */
export function computePeerIntelligence(
  snapshots: PeerSnapshotInput[],
  history: PeerHistoryInput[]
): PeerIntelligence[] {
  const historyByEnode = new Map(history.map((h) => [h.enode, h]));
  const byEnode = new Map<
    string,
    { snap: PeerSnapshotInput; qualityScore: number; nodes: Set<string> }
  >();

  for (const snap of snapshots) {
    if (!snap.enode) continue;
    const qualityScore = computePeerQualityScore({
      latencyMs: snap.latencyMs,
      protocols: snap.protocols,
      country: snap.country,
    });
    const entry = byEnode.get(snap.enode);
    if (!entry) {
      byEnode.set(snap.enode, { snap, qualityScore, nodes: new Set([snap.nodeId]) });
    } else {
      entry.nodes.add(snap.nodeId);
      entry.qualityScore = Math.max(entry.qualityScore, qualityScore);
    }
  }

  const result: PeerIntelligence[] = [];
  for (const [enode, entry] of byEnode) {
    const hist = historyByEnode.get(enode);
    const avgLatencyMs = hist?.avgLatencyMs ?? null;
    const latencyStddevMs = hist?.latencyStddevMs ?? null;

    const unstableReasons: string[] = [];
    if (latencyStddevMs !== null && latencyStddevMs >= UNSTABLE_LATENCY_STDDEV_MS) {
      unstableReasons.push(`latency jitter ${Math.round(latencyStddevMs)}ms`);
    }
    if (avgLatencyMs !== null && avgLatencyMs >= UNSTABLE_AVG_LATENCY_MS) {
      unstableReasons.push(`avg latency ${Math.round(avgLatencyMs)}ms`);
    }

    result.push({
      enode,
      name: entry.snap.name || 'Unknown',
      clientVersion: entry.snap.clientVersion || '',
      country: entry.snap.country ?? null,
      city: entry.snap.city ?? null,
      qualityScore: entry.qualityScore,
      connectedNodes: entry.nodes.size,
      avgLatencyMs,
      latencyStddevMs,
      unstable: unstableReasons.length > 0,
      unstableReasons,
    });
  }

  return result.sort((a, b) => b.qualityScore - a.qualityScore);
}

/**
 * Geographic concentration of the peer set. HHI < 0.15 is well distributed,
 * 0.15–0.25 moderate, above that concentrated (Issue #414).
 */
export function computeGeoConcentration(
  snapshots: PeerSnapshotInput[]
): GeoConcentration {
  // Count unique peers per country (not edges) so multi-node connections
  // don't skew the distribution.
  const countryByEnode = new Map<string, string>();
  for (const snap of snapshots) {
    if (!snap.enode) continue;
    if (!countryByEnode.has(snap.enode)) {
      countryByEnode.set(snap.enode, snap.country || 'Unknown');
    }
  }

  const counts = new Map<string, number>();
  for (const country of countryByEnode.values()) {
    counts.set(country, (counts.get(country) || 0) + 1);
  }

  const totalPeers = countryByEnode.size;
  const byCountry = Array.from(counts.entries())
    .map(([country, count]) => ({
      country,
      count,
      share: totalPeers > 0 ? count / totalPeers : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const hhi = byCountry.reduce((sum, c) => sum + c.share * c.share, 0);
  const top = byCountry[0] ?? null;

  // #883: a concentration verdict requires at least one peer to be
  // concentrated or distributed. With totalPeers === 0 there is nothing to
  // measure — level stays null instead of defaulting to 'low'.
  const measured = totalPeers > 0;
  let level: ConcentrationLevel | null = null;
  if (measured) {
    level = 'low';
    if (hhi >= 0.25) level = 'high';
    else if (hhi >= 0.15) level = 'moderate';
  }

  return {
    uniqueCountries: counts.size,
    totalPeers,
    hhi: Math.round(hhi * 1000) / 1000,
    topCountry: top?.country ?? null,
    topCountryShare: top ? Math.round(top.share * 1000) / 1000 : 0,
    level,
    measured,
    byCountry,
  };
}

/**
 * Detect fleet nodes at risk of eclipse/isolation: too few peers, peers in a
 * single country, or one-sided connectivity (inbound- or outbound-only).
 */
export function detectIsolationRisk(
  fleetNodes: { id: string; name: string }[],
  snapshots: PeerSnapshotInput[]
): IsolationRisk[] {
  const risks: IsolationRisk[] = [];

  for (const node of fleetNodes) {
    const peers = snapshots.filter((s) => s.nodeId === node.id && s.enode);
    const reasons: string[] = [];
    let level: IsolationRiskLevel | null = null;

    if (peers.length < MIN_HEALTHY_PEER_COUNT) {
      level = 'high';
      reasons.push(`only ${peers.length} peer${peers.length === 1 ? '' : 's'} connected`);
    }

    if (peers.length > 0) {
      const countries = new Set(peers.map((p) => p.country || 'Unknown'));
      if (countries.size === 1) {
        if (level !== 'high') level = 'medium';
        reasons.push(`all peers in ${[...countries][0]}`);
      }

      const directions = new Set(peers.map((p) => p.direction || 'outbound'));
      if (directions.size === 1) {
        if (level === null) level = 'low';
        reasons.push(`${[...directions][0]}-only connections`);
      }
    }

    if (level !== null) {
      risks.push({
        nodeId: node.id,
        nodeName: node.name || node.id,
        peerCount: peers.length,
        level,
        reasons,
      });
    }
  }

  const order: Record<IsolationRiskLevel, number> = { high: 0, medium: 1, low: 2 };
  return risks.sort(
    (a, b) => order[a.level] - order[b.level] || a.peerCount - b.peerCount
  );
}
