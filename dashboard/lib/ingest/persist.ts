/**
 * lib/ingest/persist.ts — node binding + node_metrics persistence (#634)
 *
 * Identity binding: every OTLP / remote-write stream is bound to a registered
 * node. A node-scoped API key (`skynet.api_keys.node_id`) writes only its own
 * node; a master key must name the target via the `x-node-id` header (UUID or
 * an unambiguous name — the same #544 guard as the heartbeat path). The
 * resolved UUID is what lands in `skynet.node_metrics.node_id`, so ingested
 * data joins existing node pages and alerting unchanged.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { mapSamples, type IngestSample, type MappedNodeMetrics } from './metric-map';

export class NodeUnresolvedError extends Error {}

/**
 * Resolve the node UUID a metrics batch is written against.
 * `keyNodeId` is the authenticated key's bound node (undefined for master
 * keys); `requestedNodeId` is the optional x-node-id override, master keys
 * only. Throws NodeUnresolvedError when no unambiguous node matches.
 */
export async function resolveMetricsNode(
  keyNodeId: string | undefined,
  requestedNodeId: string | undefined
): Promise<string> {
  // Node-scoped key: bound to its own node; an override may only name the
  // same node (mirrors the #552 ownership check on /telemetry/push).
  if (keyNodeId) {
    if (requestedNodeId && requestedNodeId !== keyNodeId) {
      const owner = await query('SELECT 1 FROM skynet.nodes WHERE id = $2 AND id::text = $1 LIMIT 1', [
        requestedNodeId,
        keyNodeId,
      ]);
      if ((owner.rowCount ?? 0) === 0) throw new NodeUnresolvedError('API key does not belong to this node');
      return keyNodeId;
    }
    const found = await query('SELECT id FROM skynet.nodes WHERE id = $1 LIMIT 1', [keyNodeId]);
    if ((found.rowCount ?? 0) === 0) throw new NodeUnresolvedError('Bound node not registered');
    return keyNodeId;
  }

  // Master key: must name the node explicitly.
  if (!requestedNodeId) throw new NodeUnresolvedError('x-node-id header required for master keys');
  const found = await query(
    `SELECT id FROM skynet.nodes
      WHERE id::text = $1
         OR (name = $1 AND (SELECT count(*) FROM skynet.nodes WHERE name = $1) = 1)
      LIMIT 1`,
    [requestedNodeId]
  );
  if ((found.rowCount ?? 0) === 0) throw new NodeUnresolvedError('Node unknown or ambiguous');
  return String(found.rows[0].id);
}

export interface IngestResult {
  nodeId: string;
  stored: boolean;
  mappedCount: number;
  droppedCount: number;
}

/**
 * Map a decoded batch through the curated schema and append one row to
 * skynet.node_metrics. A batch with zero mapped samples is acknowledged but
 * stores nothing (there is no raw fallback — the drop policy is absolute).
 */
export async function ingestMetricSamples(
  nodeUuid: string,
  samples: IngestSample[],
  source: 'otlp' | 'prom-remote-write'
): Promise<IngestResult> {
  const { mapped, mappedCount, droppedCount } = mapSamples(samples, source);
  if (mappedCount === 0) {
    return { nodeId: nodeUuid, stored: false, mappedCount, droppedCount };
  }
  await insertNodeMetrics(nodeUuid, mapped);
  logger.debug('[MetricsIngest] Stored mapped metrics', {
    source,
    nodeId: nodeUuid,
    mappedCount,
    droppedCount,
  });
  return { nodeId: nodeUuid, stored: true, mappedCount, droppedCount };
}

async function insertNodeMetrics(nodeUuid: string, m: MappedNodeMetrics): Promise<void> {
  await query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, sync_percent, peer_count, tx_pool_pending, tx_pool_queued, is_syncing, collected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      nodeUuid,
      m.blockHeight,
      m.syncPercent,
      m.peerCount,
      m.txPoolPending,
      m.txPoolQueued,
      m.isSyncing,
      m.collectedAt,
    ]
  );
}
