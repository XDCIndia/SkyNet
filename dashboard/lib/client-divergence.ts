/**
 * XDC SkyNet — Multi-Client Divergence Watchdog (#474)
 *
 * Intra-node, cross-client head-hash comparison. Heartbeats from multi-client
 * setups carry `clients[]` (clientType / blockHeight / headHash); each
 * heartbeat upserts the latest head per (node, client) and evaluates:
 *
 *   agree    — all clients at the same height with the same head hash
 *   lagging  — height spread across clients > LAG_THRESHOLD_BLOCKS
 *   diverged — clients at the same height report DIFFERENT head hashes
 *
 * Divergence is recorded in skynet.client_divergence_events (fingerprint
 * dedup) and fires a critical alert — this catches consensus splits even
 * when the on-node rpcproxy gate is down or misconfigured.
 */

import { fireAlert } from './alert-trigger-engine';

const LAG_THRESHOLD_BLOCKS = parseInt(process.env.CLIENT_LAG_THRESHOLD_BLOCKS || '10', 10);

export interface ClientHead {
  clientType?: string;
  clientVersion?: string;
  blockHeight?: number;
  headHash?: string;
  hashAgrees?: boolean;
}

export type DivergenceState = 'agree' | 'lagging' | 'diverged';

interface HeadRow {
  client_type: string;
  client_version: string | null;
  block_height: string | null;
  head_hash: string | null;
}

/** Pure state computation — shared by the heartbeat path and the read API. */
export function computeDivergenceState(heads: HeadRow[]): {
  state: DivergenceState;
  heightSpread: number;
  conflicting: { height: number; hashes: string[] }[];
} {
  const withHeads = heads.filter((h) => h.head_hash && h.block_height !== null);
  if (withHeads.length < 2) {
    return { state: 'agree', heightSpread: 0, conflicting: [] };
  }

  const heights = withHeads.map((h) => parseInt(h.block_height!, 10));
  const heightSpread = Math.max(...heights) - Math.min(...heights);

  // Group hashes by height — any height with 2+ distinct hashes is a split
  const byHeight = new Map<number, Set<string>>();
  for (const h of withHeads) {
    const height = parseInt(h.block_height!, 10);
    if (!byHeight.has(height)) byHeight.set(height, new Set());
    byHeight.get(height)!.add(h.head_hash!);
  }
  const conflicting = [...byHeight.entries()]
    .filter(([, hashes]) => hashes.size > 1)
    .map(([height, hashes]) => ({ height, hashes: [...hashes] }));

  if (conflicting.length > 0) {
    return { state: 'diverged', heightSpread, conflicting };
  }
  if (heightSpread > LAG_THRESHOLD_BLOCKS) {
    return { state: 'lagging', heightSpread, conflicting: [] };
  }
  return { state: 'agree', heightSpread, conflicting: [] };
}

/** Upsert the latest head per client from a heartbeat `clients[]` array. */
export async function persistClientHeads(
  client: any,
  nodeId: string,
  clients: ClientHead[]
): Promise<void> {
  for (const c of clients) {
    if (!c.clientType) continue;
    await client.query(
      `INSERT INTO skynet.node_client_heads
         (node_id, client_type, client_version, block_height, head_hash, hash_agrees, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (node_id, client_type) DO UPDATE SET
         client_version = COALESCE(EXCLUDED.client_version, skynet.node_client_heads.client_version),
         block_height   = EXCLUDED.block_height,
         head_hash      = EXCLUDED.head_hash,
         hash_agrees    = EXCLUDED.hash_agrees,
         updated_at     = NOW()`,
      [nodeId, c.clientType, c.clientVersion ?? null, c.blockHeight ?? null, c.headHash ?? null, c.hashAgrees ?? null]
    );
  }
}

/**
 * Evaluate divergence for a node from its latest stored heads.
 * Records events + alerts on diverged; auto-resolves on recovery.
 */
export async function evaluateClientDivergence(
  client: any,
  nodeId: string,
  nodeName: string
): Promise<DivergenceState> {
  const heads = await client.query(
    `SELECT client_type, client_version, block_height, head_hash
     FROM skynet.node_client_heads
     WHERE node_id = $1`,
    [nodeId]
  );

  const { state, heightSpread, conflicting } = computeDivergenceState(heads.rows);

  if (state === 'agree') {
    // Recovery: close any open events
    await client.query(
      `UPDATE skynet.client_divergence_events
       SET resolved_at = NOW()
       WHERE node_id = $1 AND resolved_at IS NULL`,
      [nodeId]
    );
    return state;
  }

  const hashKey = conflicting.length > 0
    ? conflicting[0]!.hashes.map((h) => h.slice(2, 10)).sort().join('-')
    : `spread${heightSpread}`;
  const fingerprint = `clientdiv-${nodeId.slice(0, 8)}-${state}-${hashKey}`;

  const ins = await client.query(
    `INSERT INTO skynet.client_divergence_events (node_id, fingerprint, state, detail)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (fingerprint) DO NOTHING
     RETURNING id`,
    [
      nodeId,
      fingerprint,
      state,
      JSON.stringify({ heightSpread, conflicting, heads: heads.rows }),
    ]
  );

  // Alert only on newly-detected divergence (insert won the fingerprint race)
  if (ins.rows.length > 0 && state === 'diverged') {
    const conflict = conflicting[0]!;
    await client.query(
      `UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW()
       WHERE rule_type = 'client_divergence' AND node_id = $1 AND status != 'resolved'`,
      [nodeId]
    );
    await fireAlert(client, {
      ruleType: 'client_divergence',
      nodeId,
      nodeName,
      severity: 'critical',
      title: `Client divergence on ${nodeName}`,
      message: `Clients disagree at height ${conflict.height}: ${conflict.hashes.map((h) => h.slice(0, 12)).join(' vs ')}`,
    });
  }

  return state;
}
