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
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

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
