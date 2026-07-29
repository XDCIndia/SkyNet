/**
 * lib/stats-payload.ts — single source of truth for the /stats `nodes`
 * payload: the SQL against the v_stats_* views AND the row→payload mapping
 * AND the anonymous masking variant.
 *
 * Extracted from ws-server.ts (round 12) so the Next.js server component
 * (app/stats/page.tsx SSR snapshot, issue #479) renders EXACTLY the same
 * anonymous frame the WS server broadcasts — parity by construction, no
 * duplicated mapping to drift. ws-server.ts self-executes main() and can
 * never be imported, which is why this module exists.
 *
 * SECURITY: the SSR HTML is public — always build the initial payload with
 * maskIps=true (same anon variant as unauthenticated WS consumers). Never
 * pass viewer-authenticated data into the server-rendered page.
 */

import { maskEmbeddedIps, maskPublicIp } from './mask-ip';
import { nodeSourceKey, fetchManagedNodeKeys } from './node-source';
import type { StatsNodesPayload } from './hooks/useWebSocket';

export type StatsRow = Record<string, unknown>;

/** Minimal query interface — satisfied by ws-server's pool client and by
 *  lib/db's queryWithResilience (both return { rows }). */
export type StatsQueryFn = (text: string) => Promise<{ rows: unknown[] }>;

/** Log callback for view-query failures (missing views pre-migration, DB
 *  hiccups). Receives the view name and the error; must not throw. */
export type StatsQueryErrorLogger = (view: string, error: unknown) => void;

// Same queries the WS broadcast uses — keep them here so SSR and WS can
// never drift apart.
export const STATS_NODES_SQL =
  'SELECT * FROM skynet.v_stats_nodes ORDER BY block_height DESC NULLS LAST, name ASC';
export const STATS_NETWORK_SQL = 'SELECT * FROM skynet.v_stats_network';

// #768/#771: the public SSR snapshot (app/stats/page.tsx) is fetched before
// first paint, so cap it to keep the initial HTML bounded. The live WS feed
// and the diversity API continue to use the unbounded STATS_NODES_SQL.
export const STATS_NODES_SNAPSHOT_LIMIT = 500;
export const STATS_NODES_SNAPSHOT_SQL =
  `${STATS_NODES_SQL} LIMIT ${STATS_NODES_SNAPSHOT_LIMIT}`;

export function toNumOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function chainName(chainId: number): string {
  switch (chainId) {
    case 50:   return 'XDC Mainnet';
    case 51:   return 'XDC Apothem';
    case 5151: return 'XDC Devnet';
    default:   return `Network ${chainId}`;
  }
}

export function buildNodesMessageData(
  nodeRows: StatsRow[],
  networkRows: StatsRow[],
  maskIps = false,
  /**
   * (name, chain_id) keys of agent-managed nodes (lib/node-source.ts).
   * Defaults to empty — every node reads as a peer — so existing callers
   * that don't (yet) pass this keep working, just without the distinction.
   */
  managedNodeKeys: Set<string> = new Set(),
): StatsNodesPayload {
  return {
    network: networkRows.map((row) => {
      const chainId = Number(row.chain_id);
      return {
        chainId,
        name: chainName(chainId),
        nodeCount: toNumOrNull(row.node_count) ?? 0,
        active: toNumOrNull(row.active_count) ?? 0,
        syncing: toNumOrNull(row.syncing_count) ?? 0,
        bestBlock: toNumOrNull(row.best_block),
        avgBlockTime: toNumOrNull(row.avg_block_time_ms),
        avgPropagationMs: toNumOrNull(row.avg_propagation_ms),
        // #523: false when no block has passed the replay guards in the last
        // hour — the chain's reported heights may be years stale.
        blocksFresh: row.blocks_fresh === true,
      };
    }),
    nodes: nodeRows.map((row) => ({
      // R10: names/client strings are operator-controlled and sometimes embed
      // the node's own IPv4 ("geth-apothem-203.0.113.10") — mask those too in
      // the anon variant, or the ip-field redaction is reassemblable.
      name: maskIps ? maskEmbeddedIps(String(row.name ?? '')) : String(row.name ?? ''),
      chainId: toNumOrNull(row.chain_id),
      network: (row.network as string | null) ?? null,
      ip: maskIps ? maskPublicIp((row.node_ip as string | null) ?? null) : ((row.node_ip as string | null) ?? null),
      coinbase: (row.coinbase as string | null) ?? null,
      clientType: (row.client_type as string | null) ?? null,
      clientVersion: maskIps
        ? maskEmbeddedIps((row.client_version as string | null) ?? '') || null
        : ((row.client_version as string | null) ?? null),
      blockNumber: toNumOrNull(row.block_height),
      blockHash: (row.block_hash as string | null) ?? null,
      peers: toNumOrNull(row.peer_count),
      pending: toNumOrNull(row.pending_tx),
      gasPrice: toNumOrNull(row.gas_price),
      latencyMs: toNumOrNull(row.rpc_latency_ms),
      active: Boolean(row.is_active),
      syncing: Boolean(row.is_syncing),
      mining: Boolean(row.mining),
      uptimePercent: toNumOrNull(row.uptime_percent),
      propagationMs: toNumOrNull(row.propagation_ms),
      lastCommitted:
        row.last_committed_number === null || row.last_committed_number === undefined
          ? null
          : {
              number: toNumOrNull(row.last_committed_number),
              round: toNumOrNull(row.last_committed_round),
              hash: (row.last_committed_hash as string | null) ?? null,
            },
      lat: toNumOrNull(row.location_lat),
      lng: toNumOrNull(row.location_lng),
      country: (row.location_country as string | null) ?? null,
      // Keyed on the RAW (unmasked) name/chain_id — masking is a display
      // concern and must never affect the join against the managed set.
      hasApiKey: managedNodeKeys.has(nodeSourceKey(String(row.name ?? ''), row.chain_id as number | string | null)),
    })),
  };
}

async function queryView(
  queryFn: StatsQueryFn,
  view: string,
  sql: string,
  onQueryError?: StatsQueryErrorLogger,
): Promise<StatsRow[]> {
  try {
    const result = await queryFn(sql);
    return result.rows as StatsRow[];
  } catch (error) {
    // The v_stats_* views may not exist until their migration is applied, and
    // a transient DB error must never break the page/broadcast — log and
    // return empty data.
    onQueryError?.(view, error);
    return [];
  }
}

/**
 * The ANONYMOUS `nodes` payload (IPs masked) — the only variant that may be
 * server-rendered into public HTML. Identical to the anon WS frame.
 */
export async function fetchAnonStatsNodesPayload(
  queryFn: StatsQueryFn,
  onQueryError?: StatsQueryErrorLogger,
): Promise<StatsNodesPayload> {
  const [nodeRows, networkRows, managedNodeKeys] = await Promise.all([
    queryView(queryFn, 'skynet.v_stats_nodes', STATS_NODES_SNAPSHOT_SQL, onQueryError),
    queryView(queryFn, 'skynet.v_stats_network', STATS_NETWORK_SQL, onQueryError),
    // Bounded, single-query lookup (api_keys is a handful of rows fleet-wide;
    // see lib/node-source.ts) — never joined against node_metrics.
    fetchManagedNodeKeys(queryFn).catch((error) => {
      onQueryError?.('skynet.api_keys', error);
      return new Set<string>();
    }),
  ]);
  return buildNodesMessageData(nodeRows, networkRows, true, managedNodeKeys);
}
