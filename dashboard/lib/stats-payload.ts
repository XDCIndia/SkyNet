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
import { env } from './env';
import { dedupeNodes } from './stats-dedupe';
import { listGenesisChains } from './chains';
import { decodeExtraData } from './block-view';
import type { StatsHeadBlock, StatsNodesPayload } from './hooks/useWebSocket';

export type StatsRow = Record<string, unknown>;

/** Minimal query interface — satisfied by ws-server's pool client and by
 *  lib/db's queryWithResilience (both return { rows }). */
export type StatsQueryFn = (text: string) => Promise<{ rows: unknown[] }>;

/** Log callback for view-query failures (missing views pre-migration, DB
 *  hiccups). Receives the view name and the error; must not throw. */
export type StatsQueryErrorLogger = (view: string, error: unknown) => void;

// #878: hide nodes that have stopped reporting. skynet.nodes.last_seen is
// nullable with no default (confirmed against production: a freshly
// inserted row has no heartbeat yet), and a plain `last_seen >= NOW() -
// INTERVAL ...` comparison against NULL evaluates to NULL — neither true nor
// false — so it must be excluded explicitly or a never-reported node's fate
// depends on how the predicate happens to be written. Decision: a node that
// has never reported has never been active, so NULL is treated the same as
// stale — excluded, not silently included.
//
// STATS_STALE_NODE_MINUTES is a validated (`.int().positive()`) env-sourced
// number (lib/env.ts), never a raw process.env passthrough, so interpolating
// it into the INTERVAL literal below is safe.
//
// Verified with EXPLAIN (ANALYZE, BUFFERS) against production (2026-07-29):
// v_stats_nodes' outer DISTINCT ON blocks predicate pushdown into the base
// scan, so this WHERE runs as a post-filter over the view's ~390 output rows
// (Subquery Scan ... Filter, Rows Removed by Filter: 293) — quicksort in
// memory both before and after (no `Sort Method: external merge`), and wall
// time actually dropped (~7.1ms -> ~5.0ms) because there are fewer rows left
// to sort. At this row count no new index is warranted; if the fleet grows
// into the tens of thousands an index on skynet.nodes(last_seen) would be
// the next lever, but that's a migration and out of scope here.
const STATS_STALE_NODE_MINUTES = env.STATS_STALE_NODE_MINUTES;
const STATS_NODES_STALE_FILTER =
  `v.last_seen IS NOT NULL AND v.last_seen >= NOW() - INTERVAL '${STATS_STALE_NODE_MINUTES} minutes'`;

// #1327: nodes the genesis classifier (lib/genesis-check.ts) marked 'mismatch' on a
// chain that declares a genesis hash are on an older genesis that reuses the chain id.
// Leaving them out HERE keeps them out of every consumer of this feed at once
// (Observatory, /stats, Atlas, WS, counts, peers). NULL status = not checked yet: kept.
// Chain ids come from the static registry (integers), so interpolating them is safe.
const GENESIS_CHAIN_IDS = listGenesisChains().map((c) => c.chainId);
const STATS_NODES_GENESIS_FILTER = GENESIS_CHAIN_IDS.length
  ? `NOT (COALESCE(n.genesis_status, '') = 'mismatch' AND v.chain_id IN (${GENESIS_CHAIN_IDS.join(',')}))`
  : 'TRUE';

// The indexer trails the tip, so a node's head hash is rarely in chain_blocks yet:
// per-block details (size, builder, blobs, proposer) fall back to the newest indexed
// block at most this many blocks behind the node's head, and the UI says so.
export const HEAD_FALLBACK_MAX_BLOCKS = 64;

// Same queries the WS broadcast uses — keep them here so SSR and WS can
// never drift apart.
export const STATS_NODES_SQL =
  `SELECT v.*, n.genesis_status,
          COALESCE(cb.miner, sb.miner) AS hb_miner,
          COALESCE(cb.tx_count, sb.tx_count) AS hb_tx_count,
          cb.blob_count AS hb_blob_count,
          COALESCE(cb.gas_used, sb.gas_used) AS hb_gas_used,
          COALESCE(cb.gas_limit, sb.gas_limit) AS hb_gas_cap,
          COALESCE(cb.size_bytes, n.block_size_bytes) AS hb_size_bytes,
          LEFT(cb.extra_data, 66) AS hb_extra_data,
          COALESCE(cb.timestamp, sb.block_ts) AS hb_block_ts,
          fb.number AS hb_fb_number,
          fb.miner AS hb_fb_miner,
          fb.blob_count AS hb_fb_blob_count,
          fb.size_bytes AS hb_fb_size_bytes,
          fb.extra AS hb_fb_extra_data
     FROM skynet.v_stats_nodes v
     LEFT JOIN skynet.nodes n ON n.name = v.name AND n.chain_id = v.chain_id
     LEFT JOIN skynet.chain_blocks cb ON cb.chain_id = v.chain_id AND cb.hash = v.block_hash
     LEFT JOIN skynet.stats_blocks sb ON sb.chain_id = v.chain_id AND sb.hash = v.block_hash
     LEFT JOIN LATERAL (
       SELECT c.number, c.miner, c.blob_count, c.size_bytes, LEFT(c.extra_data, 66) AS extra
         FROM skynet.chain_blocks c
        WHERE cb.hash IS NULL AND c.chain_id = v.chain_id
          AND c.number <= v.block_height AND c.number >= v.block_height - ${HEAD_FALLBACK_MAX_BLOCKS}
        ORDER BY c.number DESC LIMIT 1
     ) fb ON TRUE
    WHERE ${STATS_NODES_STALE_FILTER} AND ${STATS_NODES_GENESIS_FILTER}
    ORDER BY v.block_height DESC NULLS LAST, v.name ASC`;
export const STATS_NETWORK_SQL = 'SELECT * FROM skynet.v_stats_network';

// #768/#771: the public SSR snapshot (app/stats/page.tsx) is fetched before
// first paint, so cap it to keep the initial HTML bounded. The live WS feed
// and the diversity API continue to use the unbounded STATS_NODES_SQL.
export const STATS_NODES_SNAPSHOT_LIMIT = 500;
export const STATS_NODES_SNAPSHOT_SQL =
  `${STATS_NODES_SQL} LIMIT ${STATS_NODES_SNAPSHOT_LIMIT}`;

/**
 * #1327: chain head for genesis-declaring chains. If any node is verified ('match'),
 * head = max over those; unchecked (NULL) nodes may not override a verified head.
 * With no verified node the remaining (non-mismatch) nodes decide. Overrides
 * v_stats_network.best_block, which was computed over every node incl. mismatches.
 */
export function withGenesisHeads(networkRows: StatsRow[], nodeRows: StatsRow[]): StatsRow[] {
  if (!GENESIS_CHAIN_IDS.length) return networkRows;
  const heads = new Map<number, number | null>();
  for (const id of GENESIS_CHAIN_IDS) {
    const rows = nodeRows.filter((r) => Number(r.chain_id) === id && r.genesis_status !== 'mismatch');
    const verified = rows.filter((r) => r.genesis_status === 'match');
    const pool = verified.length ? verified : rows;
    const hs = pool.map((r) => toNumOrNull(r.block_height)).filter((h): h is number => h !== null);
    heads.set(id, hs.length ? Math.max(...hs) : null);
  }
  return networkRows.map((r) => (heads.has(Number(r.chain_id)) ? { ...r, best_block: heads.get(Number(r.chain_id)) } : r));
}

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

/**
 * Head-block details for the Node explorer. Block tables win (chain_blocks, else
 * stats_blocks, via COALESCE in STATS_NODES_SQL); the node's own coinbase and
 * gas report only fill proposer / gas used / gas limit. Unknown stays null.
 */
export function buildHeadBlock(row: StatsRow): StatsHeadBlock {
  const head = toNumOrNull(row.block_height);
  const fbNumber = toNumOrNull(row.hb_fb_number);
  // Bound enforced here too (not only in SQL) so other row sources can't widen it.
  const fbOk = fbNumber !== null && head !== null && fbNumber <= head && head - fbNumber <= HEAD_FALLBACK_MAX_BLOCKS;
  const fields: Array<'proposer' | 'blobs' | 'size' | 'builder'> = [];
  const pick = <T,>(exact: T | null, fb: T | null, field: 'proposer' | 'blobs' | 'size' | 'builder'): T | null => {
    if (exact !== null) return exact;
    if (fbOk && fb !== null) { fields.push(field); return fb; }
    return null;
  };
  const proposer = pick((row.hb_miner as string | null) ?? null, (row.hb_fb_miner as string | null) ?? null, 'proposer');
  const blobCount = pick(toNumOrNull(row.hb_blob_count), toNumOrNull(row.hb_fb_blob_count), 'blobs');
  const sizeBytes = pick(toNumOrNull(row.hb_size_bytes), toNumOrNull(row.hb_fb_size_bytes), 'size');
  const extra = pick((row.hb_extra_data as string | null) ?? null, (row.hb_fb_extra_data as string | null) ?? null, 'builder');
  const builder = decodeExtraData(extra);
  const bi = fields.indexOf('builder');
  if (builder === null && bi >= 0) fields.splice(bi, 1);
  return {
    proposer: proposer ?? (row.coinbase as string | null) ?? null,
    txCount: toNumOrNull(row.hb_tx_count),
    blobCount,
    gasUsed: toNumOrNull(row.hb_gas_used) ?? toNumOrNull(row.gas_used),
    gasLimit: toNumOrNull(row.hb_gas_cap) ?? toNumOrNull(row.gas_limit),
    sizeBytes,
    builder,
    blockTime: toIsoOrNull(row.hb_block_ts),
    fromBlock: fields.length ? { number: fbNumber as number, head: head as number, fields } : null,
  };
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
  // #1327: same rule as STATS_NODES_GENESIS_FILTER, applied again so rows from any other
  // source (fixtures, a view that predates the filter) cannot leak a mismatch node in.
  const hidden = (r: StatsRow) => r.genesis_status === 'mismatch' && GENESIS_CHAIN_IDS.includes(Number(r.chain_id));
  networkRows = withGenesisHeads(networkRows, nodeRows);
  nodeRows = nodeRows.filter((r) => !hidden(r));
  // Dedupe renamed/moved nodes by (chain, coinbase) BEFORE the per-chain
  // counts below so tiles and table agree — see lib/stats-dedupe.ts.
  const nodes = dedupeNodes(nodeRows.map((row) => ({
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
    queued: toNumOrNull(row.tx_pool_queued),
    lastSeen: toIsoOrNull(row.last_seen),
    gasPrice: toNumOrNull(row.gas_price),
    latencyMs: toNumOrNull(row.rpc_latency_ms),
    active: Boolean(row.is_active),
    syncing: Boolean(row.is_syncing),
    // #912: mining is a nullable column (skynet.v_stats_nodes.mining) — a
    // node that never reports it is "unmeasured", not "not mining". The old
    // `Boolean(row.mining)` silently turned NULL into `false`, which is
    // exactly the "absent data rendered as a confident answer" defect class
    // #912 documents (25 of 68 fresh nodes affected). Preserve the
    // three-way value (true / false / null) here so the render layer
    // (StatsNodeTable's sealingStatus()) can tell "reported not sealing"
    // apart from "never reported" instead of receiving an already-lossy
    // boolean.
    mining: row.mining === null || row.mining === undefined ? null : Boolean(row.mining),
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
    syncMode: (row.sync_mode as string | null) ?? null,
    gcMode: (row.gc_mode as string | null) ?? null,
    stateScheme: (row.state_scheme as string | null) ?? null,
    datadirBytes: toNumOrNull(row.datadir_bytes),
    datadirMeasuredAt: toIsoOrNull(row.datadir_measured_at),
    dbChaindataSize: toNumOrNull(row.db_chaindata_size),
    lastHeartbeat: toIsoOrNull(row.last_heartbeat),
    syncPercent: toNumOrNull(row.sync_percent),
    syncTargetBlock: toNumOrNull(row.sync_target_block),
    headBlock: buildHeadBlock(row),
  })));

  // #878: recompute the per-chain node/active/syncing counts from the SAME
  // (already stale-filtered, by STATS_NODES_SQL) node rows the table
  // renders, instead of trusting v_stats_network's node_count/active_count/
  // syncing_count columns — those are aggregated over the ENTIRE unfiltered
  // view and active_count/syncing_count additionally use their own
  // hardcoded 5-minute "is_active" window (migration 120), independent of
  // STATS_STALE_NODE_MINUTES. Trusting the view's numbers here would
  // silently reintroduce the exact tiles-vs-table divergence #878 exists to
  // close (worse: correctly today only because the default 15-minute
  // threshold happens to be looser than the view's 5-minute window — an
  // operator setting STATS_STALE_NODE_MINUTES below 5 would break that
  // coincidence). Deriving the counts from `nodes` makes them consistent
  // with the rendered table by construction, for any threshold.
  const countsByChain = new Map<number, { total: number; active: number; syncing: number }>();
  for (const n of nodes) {
    if (n.chainId == null) continue;
    const c = countsByChain.get(n.chainId) ?? { total: 0, active: 0, syncing: 0 };
    c.total += 1;
    if (n.active) c.active += 1;
    if (n.syncing) c.syncing += 1;
    countsByChain.set(n.chainId, c);
  }

  const network = networkRows.map((row) => {
    const chainId = Number(row.chain_id);
    const counts = countsByChain.get(chainId) ?? { total: 0, active: 0, syncing: 0 };
    return {
      chainId,
      name: chainName(chainId),
      nodeCount: counts.total,
      active: counts.active,
      syncing: counts.syncing,
      bestBlock: toNumOrNull(row.best_block),
      avgBlockTime: toNumOrNull(row.avg_block_time_ms),
      avgPropagationMs: toNumOrNull(row.avg_propagation_ms),
      // #523: false when no block has passed the replay guards in the last
      // hour — the chain's reported heights may be years stale.
      blocksFresh: row.blocks_fresh === true,
      // #913 phase 1 (deliverable 4) mapped `v_stats_network.top_miners`/
      // `best_block_hash` onto this nodes-channel summary, but nothing ever
      // consumed either field here — the `topMiners` that
      // StatsCharts/StatsPageContent actually render comes from the
      // separately-built `blocks` channel (buildBlocksMessageData's own
      // top_miners, keyed by chainId — see StatsPageContent.tsx's
      // `blocks?.topMiners`), and grepping the tree turned up no reader of
      // `bestBlockHash` either (in particular, #869's `networkConsistency`
      // compares `node.network` to the chain registry, never a block hash).
      // Two independently-built sources for the same "top miners" concept is
      // a divergence waiting to happen, so the #913 closeout removed this
      // copy rather than wiring a second consumer — deleted here, NOT
      // re-added, unless a real consumer shows up (grep for
      // `network.find(...).topMiners` / `.bestBlockHash` before reviving).
    };
  });

  return { network, nodes };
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
