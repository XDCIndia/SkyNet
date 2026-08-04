import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/peers/matrix
 *
 * Issue #105 — Connection matrix: which fleet nodes are connected to which
 * peers, based on the latest peer_snapshots per node (last 30 minutes).
 *
 * Response shape:
 * {
 *   nodes: [{ id, name, peers: [{ enode, name, clientVersion, protocols,
 *                                 direction, latencyMs, lastSeen }] }],
 *   timestamp: ISO string
 * }
 *
 * Issue #162 / SEC-006: optional auth. Anonymous callers receive the node
 * list with peer counts only — peer identities (enode/IP) require auth.
 *
 * #883: skynet.peer_snapshots is populated exclusively by the Go agent's
 * admin_peers probe, and only ~3 of 851 fleet nodes currently run that
 * agent (see #890). With 0 rows fleet-wide, every node's `peerCount: 0`
 * used to read as a genuine "this node has no peers" measurement rather
 * than "this node isn't agent-monitored". `measured`/`unmeasuredReason`
 * below disclose the coverage gap, following the same all-time-existence
 * (EXISTS, no time window) convention as services/peer-mesh.ts's
 * getMeshDataState() and app/api/v1/consensus/gap-blocks/route.ts.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

    const everRecordedResult = await query(
      `SELECT EXISTS (SELECT 1 FROM skynet.peer_snapshots) as has_ever_recorded`
    );
    const peerSnapshotsHasWriter = everRecordedResult.rows[0]?.has_ever_recorded === true;

    // Active fleet nodes (left side of the matrix)
    const nodesResult = await query(
      `SELECT id, name
       FROM skynet.nodes
       WHERE is_active = true
       ORDER BY name`
    );

    // Latest snapshot per (node, peer) within the last 30 minutes
    const peersResult = await query(
      `SELECT DISTINCT ON (ps.node_id, ps.peer_enode)
         ps.node_id,
         ps.peer_enode,
         ps.peer_name,
         ps.client_version,
         ps.protocols,
         ps.direction,
         ps.latency_ms,
         ps.collected_at
       FROM skynet.peer_snapshots ps
       JOIN skynet.nodes n ON n.id = ps.node_id
       WHERE n.is_active = true
         AND ps.collected_at > NOW() - INTERVAL '30 minutes'
       ORDER BY ps.node_id, ps.peer_enode, ps.collected_at DESC`
    );

    const peersByNode = new Map<string, any[]>();
    for (const row of peersResult.rows) {
      const list = peersByNode.get(row.node_id) || [];
      list.push({
        enode: row.peer_enode,
        name: row.peer_name || row.client_version || 'Unknown',
        clientVersion: row.client_version || '',
        protocols: row.protocols || [],
        direction: row.direction || 'outbound',
        latencyMs: row.latency_ms ?? null,
        lastSeen: row.collected_at,
      });
      peersByNode.set(row.node_id, list);
    }

    const nodes = nodesResult.rows.map((node) => {
      const peers = peersByNode.get(node.id) || [];
      return {
        id: node.id,
        name: node.name,
        peerCount: peers.length,
        peers: isAuthenticated ? peers : [],
      };
    });

    return NextResponse.json({
      nodes,
      measured: peerSnapshotsHasWriter,
      ...(peerSnapshotsHasWriter
        ? {}
        : {
            unmeasuredReason:
              'skynet.peer_snapshots has never been populated fleet-wide: only agent-monitored ' +
              'nodes report peer telemetry (~3 of 851 nodes today; see #890), so every ' +
              'peerCount: 0 above reflects a coverage gap, not a measured empty peer set.',
          }),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error fetching peer connection matrix:', error);
    return NextResponse.json(
      { error: 'Failed to fetch peer connection matrix' },
      { status: 500 }
    );
  }
}
