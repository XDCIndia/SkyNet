import { NextRequest, NextResponse } from 'next/server';
import { queryWithResilience } from '@/lib/db/resilient-client';

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/:id/peers
 *
 * Returns the latest peer snapshot for a node, plus aggregated diversity counts
 * from the nodes table.
 *
 * Response shape:
 * {
 *   diversity: { geth: N, erigon: N, nethermind: N, reth: N, unknown: N, total: N },
 *   peers: [{ ip, clientType, clientVersion, caps, direction, country, city, lat, lng }],
 *   capturedAt: ISO string | null,
 *   measured: boolean,
 *   unmeasuredReason?: string
 * }
 *
 * #883: `diversity` (peer_geth/peer_erigon/... on skynet.nodes) is written
 * on every heartbeat regardless of agent coverage — a real, broadly
 * populated source, so `diversity.total === 0` is a genuine "no diversity
 * counted yet" empty state, not fabricated. `peers`, however, reads
 * skynet.peer_snapshots, populated exclusively by the Go agent's
 * admin_peers probe (~3 of 851 fleet nodes today; see #890) — for this
 * specific node, an empty `peers` array is ambiguous between "genuinely no
 * peers" and "this node has never been agent-monitored". `measured` (an
 * all-time existence check scoped to this node_id, not fleet-wide)
 * disambiguates.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: nodeId } = await params;

  // Validate node ID — reject undefined or non-UUID strings early
  if (!nodeId || nodeId === 'undefined' || !UUID_REGEX.test(nodeId)) {
    return NextResponse.json(
      { error: 'invalid node id' },
      { status: 400 }
    );
  }

  try {
    // Fetch diversity counts from nodes table
    const diversityResult = await queryWithResilience(
      `SELECT 
         peer_geth    AS geth,
         peer_erigon  AS erigon,
         peer_nm      AS nethermind,
         peer_reth    AS reth,
         peer_unknown AS unknown
       FROM skynet.nodes
       WHERE id = $1`,
      [nodeId],
      { maxRetries: 2, baseDelay: 100 }
    );

    if (diversityResult.rowCount === 0) {
      return NextResponse.json({ error: 'Node not found' }, { status: 404 });
    }

    const div = diversityResult.rows[0];
    const total =
      (div.geth ?? 0) +
      (div.erigon ?? 0) +
      (div.nethermind ?? 0) +
      (div.reth ?? 0) +
      (div.unknown ?? 0);

    const diversity = {
      geth: div.geth ?? 0,
      erigon: div.erigon ?? 0,
      nethermind: div.nethermind ?? 0,
      reth: div.reth ?? 0,
      unknown: div.unknown ?? 0,
      total,
    };

    // Fetch latest peer snapshot batch (peers with same max(collected_at))
    const peersResult = await queryWithResilience(
      `SELECT
         remote_ip        AS ip,
         client_type      AS "clientType",
         client_version   AS "clientVersion",
         protocols        AS caps,
         direction,
         country,
         city,
         collected_at     AS "capturedAt"
       FROM skynet.peer_snapshots
       WHERE node_id = $1
         AND collected_at = (
           SELECT MAX(collected_at)
           FROM skynet.peer_snapshots
           WHERE node_id = $1
         )
       ORDER BY collected_at DESC
       LIMIT 100`,
      [nodeId],
      { maxRetries: 2, baseDelay: 100 }
    );

    const capturedAt =
      peersResult.rows.length > 0
        ? peersResult.rows[0].capturedAt ?? null
        : null;

    const peers = peersResult.rows.map((r) => ({
      ip: r.ip ?? '',
      clientType: r.clientType ?? 'unknown',
      clientVersion: r.clientVersion ?? '',
      caps: r.caps ?? [],
      direction: r.direction ?? 'outbound',
      country: r.country ?? null,
      city: r.city ?? null,
    }));

    // All-time existence check scoped to this node (no time window) — a
    // node with zero current-window peers is only a genuine measurement if
    // it has ever reported into peer_snapshots at all; otherwise it has
    // simply never been agent-monitored.
    let measured = peers.length > 0;
    if (!measured) {
      const everRecordedResult = await queryWithResilience(
        `SELECT EXISTS (SELECT 1 FROM skynet.peer_snapshots WHERE node_id = $1) as has_ever_recorded`,
        [nodeId],
        { maxRetries: 2, baseDelay: 100 }
      );
      measured = everRecordedResult.rows[0]?.has_ever_recorded === true;
    }

    return NextResponse.json({
      diversity,
      peers,
      capturedAt,
      measured,
      ...(measured
        ? {}
        : {
            unmeasuredReason:
              'This node has never reported into skynet.peer_snapshots: only agent-monitored ' +
              'fleet nodes populate it (~3 of 851 nodes today; see #890), so an empty peer ' +
              'list here reflects a coverage gap, not a measured zero-peer node.',
          }),
    });
  } catch (error) {
    console.error(`[Peers API] Error fetching peers for node ${nodeId}:`, error);
    return NextResponse.json(
      { error: 'Failed to fetch peer data' },
      { status: 500 }
    );
  }
}
