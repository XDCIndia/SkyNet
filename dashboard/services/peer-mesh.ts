/**
 * Intelligent Peer Mesh — Issue #71
 *
 * Tracks peer connections between fleet nodes.
 * Scores peers by latency and reliability.
 * Exposes topology and optimisation endpoints.
 *
 * Routes (registered in app/api/v2/mesh/):
 *   GET  /api/v2/mesh/topology  → full peer graph
 *   POST /api/v2/mesh/optimize  → suggest optimal peer sets per node
 *
 * Issue #814: `recordPeerObservation()` below had zero callers anywhere in
 * the codebase, so `skynet.peers` stayed empty forever and the topology
 * graph rendered every node with 0 inbound/outbound edges. Peer telemetry
 * *is* ingested today — the heartbeat route bulk-inserts each node's
 * observed peers (ip/client/direction/latency) into skynet.peer_snapshots —
 * but that data is keyed by remote IP, not by which *fleet* node it belongs
 * to, and getMeshTopology()'s edge matching only makes sense between two
 * fleet nodes (it looks up inbound/outbound edges by nodes.id). So the
 * missing link is: match each observed peer's remote_ip against
 * skynet.nodes.node_ip to find which edges are fleet-to-fleet, and record
 * those. `syncPeerMeshFromSnapshots()` below does that on the same interval
 * cadence as the other lightweight fleet workers, reading the ingestion path
 * that already exists rather than adding a new one.
 *
 * Issue #814 rescope (investigated, rejected — do not re-attempt without new
 * facts): the idea was to bridge `lib/p2p-crawler.ts` / `skynet.p2p_peers`
 * into this mesh as an agentless edge source. Measured against production
 * before writing any code:
 *   1. `skynet.p2p_peers` has 0 rows. `ecosystem.config.js` documents that
 *      `skynet-p2p-crawler` was removed from PM2 after never once starting —
 *      there is no writer running, so there is nothing to bridge today.
 *   2. Independent of (1), the crawler is structurally the wrong shape for
 *      this purpose even when it does run. It performs discv4 ping/pong
 *      liveness checks FROM the crawler's own transient node TO each
 *      candidate (see lib/p2p-crawler.ts's module doc: "Not implemented:
 *      findnode/neighbors DHT walking" — i.e. no RLPx handshake, no
 *      admin_peers-equivalent). Each `p2p_peers` row is single-entity
 *      liveness ("is this IP alive"), not a (peer_a, peer_b) adjacency pair —
 *      there is no second-endpoint column to join on. A crawler-fed "mesh"
 *      would just be a star graph centered on the crawler, indistinguishable
 *      from real fleet-to-fleet adjacency and worse than no graph at all.
 * Coverage (agent-monitored nodes reporting into peer_snapshots) remains the
 * only real edge source; see getMeshDataState() below for how the topology
 * response says so instead of rendering an empty graph as a healthy one.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';
import { unmeasuredState, EMPTY_STATE, READY_STATE, type DataState } from '@/lib/data-state';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface PeerEdge {
  fromNodeId: string;
  fromNodeName: string;
  toNodeId: string;
  toNodeName: string;
  /** Average latency in milliseconds; null if unknown */
  latencyMs: number | null;
  /** Fraction of probes that succeeded [0, 1] */
  reliability: number;
  /** Composite score [0, 100]; higher = better */
  score: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

export interface NodeVertex {
  nodeId: string;
  nodeName: string;
  clientType: string;
  isActive: boolean;
  peerCount: number;
  inboundEdges: number;
  outboundEdges: number;
  avgScore: number;
}

export interface MeshTopology {
  nodes: NodeVertex[];
  edges: PeerEdge[];
  generatedAt: Date;
  /**
   * Honest coverage signal (#814, following the lib/data-state.ts /
   * lib/measured-contract.ts convention): an edge requires TWO
   * agent-monitored fleet nodes, so with today's ~0.6% agent coverage a
   * `0`-edge response is usually "adjacency cannot be measured yet", not
   * "the fleet has no peer connections". Consumers must render this instead
   * of treating `edges: []` as a settled, healthy empty graph.
   *   - 'unmeasured' — fewer than 2 active fleet nodes have reported into
   *     skynet.peer_snapshots (the only current edge source); no pair can
   *     exist structurally, regardless of what the edge query returns.
   *   - 'empty'      — 2+ nodes are reporting but none of their observed
   *     peers matched another fleet node's address; a genuine (if narrow)
   *     zero-edge measurement.
   *   - 'ready'       — at least one real edge was recorded.
   */
  dataState: DataState;
}

export interface PeerSuggestion {
  nodeId: string;
  nodeName: string;
  suggestedPeers: Array<{
    nodeId: string;
    nodeName: string;
    enode: string | null;
    score: number;
    reason: string;
  }>;
  currentPeerCount: number;
  targetPeerCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scoring
// ─────────────────────────────────────────────────────────────────────────────

const LATENCY_WEIGHT = 0.4;
const RELIABILITY_WEIGHT = 0.6;
const MAX_GOOD_LATENCY_MS = 200; // anything below this is "excellent"

function computeScore(latencyMs: number | null, reliability: number): number {
  const latScore =
    latencyMs == null
      ? 50 // unknown latency → neutral
      : Math.max(0, 100 - (latencyMs / MAX_GOOD_LATENCY_MS) * 100);

  const relScore = reliability * 100;
  return Math.round(latScore * LATENCY_WEIGHT + relScore * RELIABILITY_WEIGHT);
}

// ─────────────────────────────────────────────────────────────────────────────
// Topology builder
// ─────────────────────────────────────────────────────────────────────────────

export async function getMeshTopology(): Promise<MeshTopology> {
  try {
    // Fetch all active fleet nodes
    const nodesResult = await query(`
      SELECT
        n.id          AS node_id,
        n.name        AS node_name,
        n.client_type,
        n.is_active,
        n.peer_count
      FROM skynet.nodes n
      WHERE n.is_active = true
      ORDER BY n.name
    `);

    // Fetch peer connections recorded in the peers table
    const peersResult = await query(`
      SELECT
        p.node_id     AS from_node_id,
        fn.name       AS from_node_name,
        p.peer_id     AS peer_enode,
        p.peer_name   AS to_node_name,
        p.latency_ms,
        p.is_trusted,
        p.created_at  AS first_seen_at,
        p.updated_at  AS last_seen_at
      FROM skynet.peers p
      LEFT JOIN skynet.nodes fn ON fn.id = p.node_id
      WHERE p.is_active = true
    `).catch(() => ({ rows: [] as any[] })); // table may not exist yet

    // Build edge list
    const edges: PeerEdge[] = peersResult.rows.map((row: any) => {
      const latencyMs = row.latency_ms ? Number(row.latency_ms) : null;
      const reliability = row.is_trusted ? 0.95 : 0.7;
      return {
        fromNodeId: String(row.from_node_id),
        fromNodeName: String(row.from_node_name ?? 'unknown'),
        toNodeId: String(row.peer_enode ?? 'unknown'),
        toNodeName: String(row.to_node_name ?? 'unknown'),
        latencyMs,
        reliability,
        score: computeScore(latencyMs, reliability),
        firstSeenAt: new Date(row.first_seen_at),
        lastSeenAt: new Date(row.last_seen_at),
      };
    });

    // Build vertex list with aggregated edge counts
    const nodes: NodeVertex[] = nodesResult.rows.map((row: any) => {
      const outbound = edges.filter((e) => e.fromNodeId === String(row.node_id));
      const inbound = edges.filter((e) => e.toNodeId === String(row.node_id));
      const allScores = [...outbound, ...inbound].map((e) => e.score);
      const avgScore =
        allScores.length > 0
          ? Math.round(allScores.reduce((a, b) => a + b, 0) / allScores.length)
          : 0;

      return {
        nodeId: String(row.node_id),
        nodeName: String(row.node_name),
        clientType: String(row.client_type ?? 'unknown'),
        isActive: Boolean(row.is_active),
        peerCount: Number(row.peer_count ?? 0),
        inboundEdges: inbound.length,
        outboundEdges: outbound.length,
        avgScore,
      };
    });

    const dataState = await getMeshDataState(edges.length);

    return { nodes, edges, generatedAt: new Date(), dataState };
  } catch (err) {
    logger.error('[PeerMesh] getMeshTopology error', { err });
    throw err;
  }
}

/**
 * Coverage check backing MeshTopology.dataState (#814). An edge requires two
 * agent-monitored fleet nodes (peer_snapshots is populated exclusively by the
 * Go agent's admin_peers probe, per this file's top-of-file comment), so
 * count distinct reporting nodes before trusting a `0`-edge result.
 */
async function getMeshDataState(edgeCount: number): Promise<DataState> {
  if (edgeCount > 0) return READY_STATE;

  const reportingCount = await query(`
    SELECT COUNT(DISTINCT node_id) AS n FROM skynet.peer_snapshots
  `).then(
    (r) => Number(r.rows[0]?.n ?? 0),
    () => 0, // peer_snapshots missing/unreadable — treat as no coverage, not a crash
  );

  if (reportingCount < 2) {
    return unmeasuredState(
      `Mesh adjacency requires at least 2 agent-monitored fleet nodes reporting peer telemetry; ` +
        `only ${reportingCount} node(s) currently report into skynet.peer_snapshots. ` +
        `An edge source independent of agent adoption was investigated (issue #814) and found ` +
        `unusable: skynet.p2p_peers has 0 rows (its worker was removed from PM2, never started) ` +
        `and, structurally, that crawler records single-endpoint liveness, not peer-to-peer ` +
        `adjacency, so it cannot supply fleet-to-fleet edges even when populated.`,
    );
  }

  return EMPTY_STATE;
}

// ─────────────────────────────────────────────────────────────────────────────
// Optimisation: suggest best peers for each node
// ─────────────────────────────────────────────────────────────────────────────

const TARGET_PEER_COUNT = 10;

export async function optimisePeerMesh(): Promise<PeerSuggestion[]> {
  const topology = await getMeshTopology();

  const suggestions: PeerSuggestion[] = [];

  for (const node of topology.nodes) {
    // Current peers this node is connected to
    const currentPeerIds = new Set(
      topology.edges
        .filter((e) => e.fromNodeId === node.nodeId)
        .map((e) => e.toNodeId)
    );

    // Score all other fleet nodes as candidate peers
    const candidates = topology.nodes
      .filter((n) => n.nodeId !== node.nodeId && !currentPeerIds.has(n.nodeId))
      .map((candidate) => {
        // Find any existing edge data for this pair
        const existingEdge = topology.edges.find(
          (e) =>
            (e.fromNodeId === node.nodeId && e.toNodeId === candidate.nodeId) ||
            (e.fromNodeId === candidate.nodeId && e.toNodeId === node.nodeId)
        );

        const score = existingEdge?.score ?? candidate.avgScore ?? 50;

        // Build a human-readable reason
        let reason = '';
        if (existingEdge) {
          reason = `Known peer, score ${score}/100`;
        } else if (candidate.clientType !== node.clientType) {
          reason = `Cross-client diversity (${candidate.clientType})`;
          // Slightly boost cross-client peers for diversity
        } else {
          reason = `Same client type (${candidate.clientType}), score ${score}/100`;
        }

        return {
          nodeId: candidate.nodeId,
          nodeName: candidate.nodeName,
          enode: null as string | null,
          score,
          reason,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, TARGET_PEER_COUNT);

    suggestions.push({
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      suggestedPeers: candidates,
      currentPeerCount: node.peerCount,
      targetPeerCount: TARGET_PEER_COUNT,
    });
  }

  return suggestions;
}

// ─────────────────────────────────────────────────────────────────────────────
// Record a peer observation (called from telemetry pipeline or heartbeat)
// ─────────────────────────────────────────────────────────────────────────────

export async function recordPeerObservation(
  nodeId: string,
  peerEnode: string,
  peerName: string,
  latencyMs: number | null,
  isTrusted: boolean
): Promise<void> {
  try {
    await query(
      `INSERT INTO skynet.peers
         (node_id, peer_id, peer_name, latency_ms, is_trusted, is_active, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, true, NOW(), NOW())
       ON CONFLICT (node_id, peer_id)
       DO UPDATE SET
         peer_name   = EXCLUDED.peer_name,
         latency_ms  = EXCLUDED.latency_ms,
         is_trusted  = EXCLUDED.is_trusted,
         is_active   = true,
         updated_at  = NOW()`,
      [nodeId, peerEnode, peerName, latencyMs, isTrusted]
    );
  } catch (err: any) {
    // Silently skip if peers table not yet created
    if (!err.message?.includes('does not exist')) {
      logger.error('[PeerMesh] recordPeerObservation error', { err });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sync fleet-to-fleet edges from ingested peer telemetry (Issue #814)
// ─────────────────────────────────────────────────────────────────────────────

interface FleetPeerRow {
  from_node_id: string;
  to_node_id: string;
  to_node_name: string | null;
  latency_ms: number | string | null;
}

/**
 * Read each fleet node's most recently reported peer_snapshots batch and,
 * for every observed peer whose remote_ip matches another fleet node's
 * IP, record a peer-mesh edge between the two. This is the only place
 * fleet-to-fleet adjacency can be derived today: peer_snapshots knows which
 * IPs a node saw, and nodes.node_ip / nodes.ipv4 is the fleet's own address
 * book.
 *
 * The match is against COALESCE(NULLIF(node_ip, ''), host(ipv4)), not
 * node_ip alone: per migrations 009/030, heartbeat/agent-ingested nodes
 * (the only source of peer_snapshots rows, since only the Go agent's
 * admin_peers probe populates that table) only ever populate the `ipv4`
 * inet column — node_ip is exclusively an ethstats-ingest field and stays
 * NULL/'' for agent nodes. Joining on node_ip alone would silently match
 * zero rows for the very nodes this feature exists to connect.
 *
 * Peers that are not themselves fleet-monitored nodes (the overwhelming
 * majority of a real XDC node's peer set) are intentionally not recorded —
 * skynet.peers/getMeshTopology() only has meaning between two rows of
 * skynet.nodes, matching the "Fleet-Aware Topology Optimization" framing in
 * services/peer-mesh.ts's own doc comment and issue #71.
 */
export async function syncPeerMeshFromSnapshots(): Promise<{ edgesRecorded: number }> {
  const rows = await queryAll<FleetPeerRow>(`
    SELECT DISTINCT ON (ps.node_id, n2.id)
      ps.node_id::text   AS from_node_id,
      n2.id::text        AS to_node_id,
      n2.name            AS to_node_name,
      ps.latency_ms
    FROM skynet.peer_snapshots ps
    JOIN (
      SELECT node_id, MAX(collected_at) AS latest_at
      FROM skynet.peer_snapshots
      GROUP BY node_id
    ) latest ON latest.node_id = ps.node_id AND latest.latest_at = ps.collected_at
    JOIN skynet.nodes n2 ON COALESCE(NULLIF(n2.node_ip, ''), host(n2.ipv4)) = ps.remote_ip
    WHERE ps.remote_ip IS NOT NULL
      AND ps.remote_ip <> ''
      AND n2.id <> ps.node_id
    ORDER BY ps.node_id, n2.id, ps.latency_ms ASC NULLS LAST
  `).catch((err) => {
    // Tolerant of peer_snapshots/nodes not existing yet, same contract as
    // getMeshTopology()'s peers-table lookup.
    logger.error('[PeerMesh] syncPeerMeshFromSnapshots query error', { err });
    return [] as FleetPeerRow[];
  });

  let edgesRecorded = 0;
  for (const row of rows) {
    const latencyMs = row.latency_ms == null ? null : Number(row.latency_ms);
    await recordPeerObservation(
      row.from_node_id,
      row.to_node_id,
      row.to_node_name ?? 'unknown',
      latencyMs,
      false,
    );
    edgesRecorded++;
  }

  if (edgesRecorded > 0) {
    logger.info('[PeerMesh] syncPeerMeshFromSnapshots recorded edges', { edgesRecorded });
  }

  return { edgesRecorded };
}

export function startPeerMeshSync(
  intervalMs: number = parseInt(process.env.PEER_MESH_SYNC_INTERVAL_MS || '300000', 10),
): void {
  logger.info(`[PeerMesh] Starting peer mesh sync (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('PeerMeshSync', async () => { await syncPeerMeshFromSnapshots(); }, {
    intervalMs,
    runImmediately: true,
  });
}

export function stopPeerMeshSync(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
