import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';
import {
  buildPeerGraph,
  computeGeoConcentration,
  computePeerIntelligence,
  detectIsolationRisk,
  PeerSnapshotInput,
  PeerHistoryInput,
} from '@/lib/peer-intelligence';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/peers/intelligence
 *
 * Issue #414 — Peer Intelligence Graph. Aggregates peer_snapshots into:
 * - graph: fleet nodes ↔ peers with per-edge quality/latency
 * - peers: per-peer quality, reach and stability (unstable peers flagged)
 * - geo: geographic concentration (HHI over peer countries)
 * - isolation: fleet nodes at risk of eclipse/isolation
 * - summary: headline counts
 *
 * Issue #162 / SEC-006: optional auth. Anonymous callers receive aggregates
 * and the graph without peer identities (enodes are masked); authenticated
 * callers get full peer details.
 *
 * #883: skynet.peer_snapshots is populated exclusively by the Go agent's
 * admin_peers probe (see services/peer-mesh.ts), and only ~3 of 851 fleet
 * nodes currently run that agent (the peer-detail fix lands fleet-wide only
 * once binaries are redistributed via #890). With 0 rows fleet-wide, every
 * derived field here — graph, peers, isolation, and especially `geo.level`
 * — used to read as a genuine measurement of a well-connected, undispersed
 * fleet. `measured`/`unmeasuredReason` below disclose the coverage gap; the
 * worst instance was `geo.level: 'low'` (a "low concentration risk"
 * verdict) computed from zero peers — fixed at the source in
 * lib/peer-intelligence.ts's computeGeoConcentration(), which now reports
 * `measured: false, level: null` instead of defaulting to 'low'.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

    // All-time existence check (no time window) — a windowed query
    // returning zero rows cannot by itself distinguish "no agent has ever
    // reported peer telemetry" from "genuinely nothing new in this 30-minute
    // window". Same convention as services/peer-mesh.ts's getMeshDataState()
    // and app/api/v1/consensus/gap-blocks/route.ts's everRecordedResult.
    const everRecordedResult = await query(
      `SELECT EXISTS (SELECT 1 FROM skynet.peer_snapshots) as has_ever_recorded`
    );
    const peerSnapshotsHasWriter = everRecordedResult.rows[0]?.has_ever_recorded === true;
    const unmeasuredReason = peerSnapshotsHasWriter
      ? undefined
      : 'skynet.peer_snapshots has never been populated fleet-wide: only agent-monitored ' +
        'nodes report peer telemetry (~3 of 851 nodes today; see #890), so graph/peers/geo/' +
        'isolation below reflect a coverage gap, not a measured fleet-wide topology.';

    const nodesResult = await query(
      `SELECT id, name
       FROM skynet.nodes
       WHERE is_active = true
       ORDER BY name`
    );

    // Latest snapshot per (node, peer) within the last 30 minutes
    const currentResult = await query(
      `SELECT DISTINCT ON (ps.node_id, ps.peer_enode)
         ps.node_id,
         n.name AS node_name,
         ps.peer_enode,
         ps.peer_name,
         ps.client_version,
         ps.protocols,
         ps.direction,
         ps.latency_ms,
         ps.country,
         ps.city
       FROM skynet.peer_snapshots ps
       JOIN skynet.nodes n ON n.id = ps.node_id
       WHERE n.is_active = true
         AND ps.collected_at > NOW() - INTERVAL '30 minutes'
       ORDER BY ps.node_id, ps.peer_enode, ps.collected_at DESC`
    );

    // 24h history per peer for stability analysis
    const historyResult = await query(
      `SELECT ps.peer_enode,
              COUNT(*)::int AS snapshots,
              COUNT(DISTINCT ps.node_id)::int AS nodes,
              AVG(ps.latency_ms)::float AS avg_latency_ms,
              STDDEV_SAMP(ps.latency_ms)::float AS latency_stddev_ms
       FROM skynet.peer_snapshots ps
       JOIN skynet.nodes n ON n.id = ps.node_id
       WHERE n.is_active = true
         AND ps.collected_at > NOW() - INTERVAL '24 hours'
       GROUP BY ps.peer_enode`
    );

    const fleetNodes = nodesResult.rows.map((row) => ({
      id: row.id as string,
      name: row.name as string,
    }));

    const snapshots: PeerSnapshotInput[] = currentResult.rows.map((row) => ({
      nodeId: row.node_id,
      nodeName: row.node_name || row.node_id,
      enode: row.peer_enode,
      name: row.peer_name || row.client_version || 'Unknown',
      clientVersion: row.client_version || '',
      protocols: row.protocols || [],
      direction: row.direction || 'outbound',
      latencyMs: row.latency_ms ?? null,
      country: row.country ?? null,
      city: row.city ?? null,
    }));

    const history: PeerHistoryInput[] = historyResult.rows.map((row) => ({
      enode: row.peer_enode,
      snapshots: row.snapshots,
      nodes: row.nodes,
      avgLatencyMs: row.avg_latency_ms ?? null,
      latencyStddevMs: row.latency_stddev_ms ?? null,
    }));

    const graph = buildPeerGraph(snapshots);
    const peers = computePeerIntelligence(snapshots, history);
    const geo = computeGeoConcentration(snapshots);
    const isolation = detectIsolationRisk(fleetNodes, snapshots);

    const avgQuality =
      peers.length > 0
        ? Math.round(peers.reduce((sum, p) => sum + p.qualityScore, 0) / peers.length)
        : null;

    // Anonymous callers get stable aliases instead of enodes — raw enode
    // prefixes ("enode://…") collide, so alias per unique peer instead.
    const aliasByEnode = new Map<string, string>();
    if (!isAuthenticated) {
      for (const node of graph.nodes) {
        if (node.kind === 'peer' && !aliasByEnode.has(node.id)) {
          aliasByEnode.set(node.id, `peer-${aliasByEnode.size + 1}`);
        }
      }
    }
    const alias = (enode: string) => aliasByEnode.get(enode) ?? enode;

    return NextResponse.json({
      graph: {
        nodes: graph.nodes.map((node) =>
          node.kind === 'peer' && !isAuthenticated
            ? { ...node, id: alias(node.id), label: alias(node.id) }
            : node
        ),
        edges: isAuthenticated
          ? graph.edges
          : graph.edges.map((edge) => ({ ...edge, to: alias(edge.to) })),
      },
      peers: isAuthenticated
        ? peers
        : peers.map((peer) => ({ ...peer, enode: alias(peer.enode) })),
      geo: {
        ...geo,
        ...(geo.measured ? {} : { unmeasuredReason }),
      },
      isolation,
      summary: {
        fleetNodes: fleetNodes.length,
        uniquePeers: peers.length,
        connections: graph.edges.length,
        avgQuality,
        unstablePeers: peers.filter((p) => p.unstable).length,
        isolationRisks: isolation.length,
      },
      // #883: whole-response coverage disclosure — see module doc above.
      measured: peerSnapshotsHasWriter,
      ...(peerSnapshotsHasWriter ? {} : { unmeasuredReason }),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error building peer intelligence:', error);
    return NextResponse.json(
      { error: 'Failed to build peer intelligence' },
      { status: 500 }
    );
  }
}
