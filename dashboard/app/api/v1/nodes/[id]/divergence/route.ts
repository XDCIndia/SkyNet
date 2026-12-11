import { NextRequest, NextResponse } from 'next/server';
import { queryAll, queryOne } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/nodes/[id]/divergence
 * Epic #474 — per-node divergence history.
 *
 * Returns:
 *   - clientHeads: latest reported head per client running on this node
 *     (skynet.node_client_heads, migration 155), with an inSync flag that is
 *     false when the node's clients disagree on the hash at a shared height.
 *   - events: divergence events involving this node from
 *     skynet.block_divergence_events (migrations 006/116), newest first.
 *
 * Query params:
 *   limit — max events to return (default 50, max 200)
 *
 * Both tables degrade gracefully: when a migration has not been applied the
 * corresponding `available` flag is false and the list is empty.
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function isMissingTable(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

function hashPrefix(hash: unknown): string | null {
  return typeof hash === 'string' && hash.length > 0 ? hash.slice(0, 12) : null;
}

/** inSync: at the highest height reported by ≥2 clients, hashes must agree. */
function headsInSync(clients: { blockHeight: number; blockHash: string | null }[]): boolean | null {
  const byHeight = new Map<number, string[]>();
  for (const c of clients) {
    if (!c.blockHeight || !c.blockHash) continue;
    if (!byHeight.has(c.blockHeight)) byHeight.set(c.blockHeight, []);
    byHeight.get(c.blockHeight)!.push(c.blockHash.toLowerCase());
  }
  const reference = [...byHeight.entries()]
    .filter(([, hashes]) => hashes.length >= 2)
    .map(([height]) => height)
    .sort((a, b) => b - a)[0];
  if (reference === undefined) return null;
  return new Set(byHeight.get(reference)!).size <= 1;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const nodeId = (await params).id;

    const { searchParams } = new URL(request.url);
    const parsedLimit = parseInt(searchParams.get('limit') || String(DEFAULT_LIMIT), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, MAX_LIMIT)
      : DEFAULT_LIMIT;

    const node = await queryOne(
      'SELECT id, name, client_type FROM skynet.nodes WHERE id = $1',
      [nodeId]
    );
    if (!node) {
      return NextResponse.json(
        { error: 'Node not found', code: 'NODE_NOT_FOUND' },
        { status: 404 }
      );
    }

    let headsAvailable = true;
    let headRows: any[] = [];
    try {
      headRows = await queryAll(
        `SELECT client_type, client_version, block_height, block_hash, is_syncing, reported_at
           FROM skynet.node_client_heads
          WHERE node_id = $1
          ORDER BY client_type`,
        [nodeId]
      ) ?? [];
    } catch (err: any) {
      if (isMissingTable(err)) {
        headsAvailable = false; // migration 155 not applied yet
      } else {
        throw err;
      }
    }

    const clients = headRows.map((row: any) => ({
      clientType: String(row.client_type),
      clientVersion: row.client_version != null ? String(row.client_version) : null,
      blockHeight: Number(row.block_height) || 0,
      hashPrefix: hashPrefix(row.block_hash),
      isSyncing: Boolean(row.is_syncing),
      reportedAt: row.reported_at,
    }));

    let eventsAvailable = true;
    let eventRows: any[] = [];
    try {
      eventRows = await queryAll(
        `SELECT e.id, e.block_height,
                e.node_a_id, e.node_a_hash, e.node_b_id, e.node_b_hash,
                e.detected_at, e.resolved_at,
                na.name        AS node_a_name,
                na.client_type AS node_a_client_type,
                nb.name        AS node_b_name,
                nb.client_type AS node_b_client_type
           FROM skynet.block_divergence_events e
           LEFT JOIN skynet.nodes na ON na.id = e.node_a_id
           LEFT JOIN skynet.nodes nb ON nb.id = e.node_b_id
          WHERE e.node_a_id = $1 OR e.node_b_id = $1
          ORDER BY e.detected_at DESC
          LIMIT $2`,
        [nodeId, limit]
      ) ?? [];
    } catch (err: any) {
      if (isMissingTable(err)) {
        eventsAvailable = false; // migrations 006/116 not applied yet
      } else {
        throw err;
      }
    }

    const events = eventRows.map((row: any) => {
      const resolvedAt = row.resolved_at ?? null;
      return {
        id: Number(row.id),
        blockHeight: Number(row.block_height),
        nodeA: {
          id: String(row.node_a_id),
          name: row.node_a_name != null ? String(row.node_a_name) : null,
          clientType: row.node_a_client_type != null ? String(row.node_a_client_type) : 'unknown',
          hashPrefix: hashPrefix(row.node_a_hash),
        },
        nodeB: {
          id: String(row.node_b_id),
          name: row.node_b_name != null ? String(row.node_b_name) : null,
          clientType: row.node_b_client_type != null ? String(row.node_b_client_type) : 'unknown',
          hashPrefix: hashPrefix(row.node_b_hash),
        },
        detectedAt: row.detected_at,
        resolvedAt,
        state: resolvedAt ? 'resolved' as const : 'active' as const,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        nodeId,
        nodeName: node.name != null ? String(node.name) : null,
        clientHeads: {
          available: headsAvailable,
          inSync: headsAvailable
            ? headsInSync(headRows.map((row: any) => ({
                blockHeight: Number(row.block_height) || 0,
                blockHash: typeof row.block_hash === 'string' ? row.block_hash : null,
              })))
            : null,
          clients,
        },
        events: {
          available: eventsAvailable,
          activeCount: events.filter((e) => e.state === 'active').length,
          items: events,
        },
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching node divergence history:', error);

    return NextResponse.json(
      { error: 'Failed to fetch node divergence history', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
