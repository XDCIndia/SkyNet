/**
 * DB collection layer for operator attribution + operator-weighted
 * diversity (issue #646).
 *
 * Pulls the live fleet nodes (name/coinbase/IP/client), the latest
 * masternode candidate owner per coinbase (the registration address), and
 * the stored manual attributions, then merges them through the pure
 * clustering layer in lib/operator-attribution.ts. Kept separate so the
 * computation layer stays pure and unit-testable.
 */

import { queryAll } from '@/lib/db';
import {
  attributeNodes,
  listAttributions,
  normalizeAddress,
  type NodeAttribution,
  type OperatorNodeInput,
  type StoredAttribution,
} from '@/lib/operator-attribution';

// "Live" = reported within this window; matches the decentralization inputs.
const LIVE_WINDOW = '15 minutes';
// Masternode snapshots are infrequent; use the latest owner per address
// within a week.
const OWNER_WINDOW = '7 days';

export interface OperatorAttributionInputs {
  nodes: OperatorNodeInput[];
  /** null when migration 160 has not been applied (degraded mode). */
  manualAttributions: StoredAttribution[] | null;
}

export async function collectOperatorAttributionInputs(): Promise<OperatorAttributionInputs> {
  const [nodeRows, ownerRows, manualAttributions] = await Promise.all([
    queryAll(
      `SELECT name, coinbase, node_ip, client_type
       FROM skynet.v_stats_nodes
       WHERE name IS NOT NULL
         AND last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'`,
    ),
    queryAll(
      `SELECT DISTINCT ON (address) address, owner
       FROM skynet.masternode_snapshots
       WHERE chain_id = 50 AND owner IS NOT NULL
         AND collected_at >= NOW() - INTERVAL '${OWNER_WINDOW}'
       ORDER BY address, collected_at DESC`,
    ),
    listAttributions(),
  ]);

  // Registration address per coinbase — a node's owner comes from the
  // masternode candidate registered under its coinbase.
  const ownerByCoinbase = new Map<string, string>();
  for (const r of ownerRows as any[]) {
    const coinbase = normalizeAddress(r.address);
    const owner = normalizeAddress(r.owner);
    if (coinbase !== '' && owner !== '') ownerByCoinbase.set(coinbase, owner);
  }

  const nodes: OperatorNodeInput[] = (nodeRows as any[]).map(r => {
    const coinbase = normalizeAddress(r.coinbase) || null;
    return {
      name: r.name,
      coinbase,
      owner: coinbase != null ? (ownerByCoinbase.get(coinbase) ?? null) : null,
      ip: r.node_ip ?? null,
      clientType: r.client_type ?? null,
    };
  });

  return { nodes, manualAttributions };
}

/**
 * Compute per-node attributions from collected inputs. Manual rows win;
 * missing migration 160 degrades to heuristics-only (manualAttributions
 * null → treated as none).
 */
export function buildNodeAttributions(inputs: OperatorAttributionInputs): NodeAttribution[] {
  return attributeNodes(inputs.nodes, inputs.manualAttributions ?? []);
}
