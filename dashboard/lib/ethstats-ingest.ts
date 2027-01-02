/**
 * XDC SkyNet — Ethstats ingestion helpers
 *
 * Pure parsing / mapping functions (no I/O) so they are unit-testable,
 * plus a single DB upsert function that mirrors the heartbeat route.
 *
 * Wire protocol reference: ethstats / XDC GP5 geth
 *   {"emit": ["<event>", <payload>]}
 */

import { Pool } from 'pg';
import { getChainConfig } from './chains';
import { insertEthstatsRow } from '@/lib/db/queries/node-metrics-internal';

// =============================================================================
// Types — wire protocol
// =============================================================================

export interface HelloInfo {
  name?: string;
  node?: string;
  port?: number | string;
  net?: string;
  protocol?: string;
  api?: string;
  os?: string;
  os_v?: string;
  client?: string;
  canUpdateHistory?: boolean;
  coinbase?: string;
  /** XDC GP5 ≥ v1.17.9: sync mode ("full"|"snap"|"fast"|"minimal"). Old clients omit this. */
  syncMode?: string;
  /** XDC GP5 ≥ v1.17.9: garbage-collection mode ("full"|"archive"). Old clients omit this. */
  gcMode?: string;
  /** XDC GP5 ≥ v1.17.9: state trie storage scheme ("hash"|"path"). Old clients omit this. */
  stateScheme?: string;
}

export interface HelloPayload {
  id: string;
  info: HelloInfo;
  secret: string;
}

export interface BlockPayload {
  id: string;
  block?: {
    number?: number | string;
    hash?: string;
    parentHash?: string;
    timestamp?: number | string;
    miner?: string;
    gasUsed?: number | string;
    gasLimit?: number | string;
    difficulty?: string | number;
    totalDifficulty?: string | number;
    transactions?: Array<{ hash: string }>;
    transactionsRoot?: string;
    stateRoot?: string;
    uncles?: unknown[];
    /** encoded block size in bytes; reporters that don't know it send 0 */
    size?: number | string;
  };
  latestCommittedBlockInfo?: {
    number?: number | string;
    hash?: string;
    round?: number | string;
  };
}

export interface StatsPayload {
  id: string;
  stats?: {
    active?: boolean;
    syncing?: boolean;
    peers?: number | string;
    gasPrice?: number | string;
    uptime?: number | string;
    mining?: boolean;
    hashrate?: number | string;
    /** on-disk datadir size in bytes, cached by the reporter (recomputed every few minutes) */
    nodeSizeBytes?: number | string;
  };
}

export interface PendingPayload {
  id: string;
  stats?: {
    pending?: number | string;
  };
}

export interface LatencyPayload {
  id: string;
  latency?: string | number;
}

export interface NodePingPayload {
  id: string;
  clientTime?: string;
}

// =============================================================================
// Types — normalised record written to the DB
// =============================================================================

export interface EthstatsNodeRecord {
  /** node name (from hello.id / stats.id) */
  name: string;
  /** chain id, numeric (50 = mainnet, 51 = apothem) */
  chainId?: number;
  /** human network name */
  network?: string;
  clientVersion?: string;
  clientType: string;
  /**
   * The node's OWN configured coinbase — only ever from its own report
   * (hello.info.coinbase). Never the block miner (#1207: mapping block.miner
   * here stamped every node with whoever sealed its latest block).
   */
  coinbase?: string;
  /** Sealer of the reported block → skynet.stats_blocks.miner only. */
  miner?: string;
  blockHeight?: number;
  blockHash?: string;
  peerCount?: number;
  isSyncing?: boolean;
  isActive?: boolean;
  pendingTx?: number;
  gasPrice?: number;
  /** uptime percent (0-100) reported by the node → skynet.nodes.uptime_percent */
  uptimePercent?: number;
  mining?: boolean;
  /** rpc latency in ms */
  latencyMs?: number;
  /** gas used by the latest block */
  gasUsed?: number;
  /** gas limit of the latest block */
  gasLimit?: number;
  /** difficulty of the latest block (kept as string to preserve NUMERIC precision) */
  difficulty?: string;
  /** transaction count of the latest block */
  txCount?: number;
  /** latest block timestamp (unix seconds) — used for avg-block-time computations */
  blockTime?: number;
  /** XDC GP5 latest committed block info */
  lastCommittedNumber?: number;
  lastCommittedRound?: number;
  lastCommittedHash?: string;
  /** remote IP of the node's websocket connection */
  nodeIp?: string;
  /** XDC GP5 ≥ v1.17.9: sync mode ("full"|"snap"|"fast"|"minimal"); null when not reported. */
  syncMode?: string;
  /** XDC GP5 ≥ v1.17.9: gc mode ("full"|"archive"); null when not reported. */
  gcMode?: string;
  /** XDC GP5 ≥ v1.17.9: state scheme ("hash"|"path"); null when not reported. */
  stateScheme?: string;
  /** size of the reported block in bytes → skynet.nodes.block_size_bytes */
  blockSizeBytes?: number;
  /** node-reported datadir size → skynet.nodes.datadir_bytes */
  nodeSizeBytes?: number;
}

// =============================================================================
// Secret validation
// =============================================================================

/**
 * Constant-time comparison to avoid timing attacks.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still do the compare on padded strings to keep timing uniform-ish
    let diff = 0;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0; // always false when lengths differ
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Validate an incoming secret against the allowed list.
 * Returns true if valid.
 */
export function validateSecret(secret: string, allowedRaw: string): boolean {
  const allowed = allowedRaw.split('|').filter(Boolean);
  return allowed.some((s) => safeEqual(secret, s));
}

// =============================================================================
// Envelope parsing
// =============================================================================

export interface EmitEnvelope {
  event: string;
  payload: any;
}

/**
 * Parse a raw text frame.
 *
 * Returns null if:
 *  - it is a Primus control string (primus::ping/pong)
 *  - JSON parse fails
 *  - not an emit envelope
 */
export function parseEnvelope(raw: string): EmitEnvelope | null {
  // Primus control frames are bare JSON strings, e.g. "primus::ping::1234"
  if (raw.startsWith('"primus::')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as Record<string, unknown>)['emit'])
  ) {
    return null;
  }

  const emit = (parsed as Record<string, unknown[]>)['emit'];
  if (!emit) return null;
  const event = emit[0];
  if (typeof event !== 'string') return null;

  return { event, payload: emit[1] };
}

// =============================================================================
// Helpers
// =============================================================================

/** Coerce number-or-string block fields to a safe integer */
function toInt(v: number | string | undefined | null): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'string' ? parseInt(v, 10) : Math.floor(v);
  return isNaN(n) ? undefined : n;
}

/**
 * Map ethstats net string → { chainId, network }.
 *
 * `net` is the numeric chain id as a string (ethstats convention). The
 * network *name* comes from the chain registry (#495/#826) so every chain —
 * not just 50/51 — gets a real network key (`mainnet`, `apothem`, `devnet`,
 * or the registry's `chain-<id>` fallback) instead of `undefined`. There is
 * no allowlist here: a chain id that parses is accepted regardless of
 * whether it has a registry entry.
 */
/** A size of 0 (placeholder) or less is "not reported", never a real 0. */
function positiveInt(v: number | string | undefined | null): number | undefined {
  const n = typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) ? parseInt(v, 16) : toInt(v);
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

function mapNetwork(net: string | undefined): { chainId?: number; network?: string } {
  if (!net) return {};
  const n = net.trim();
  const id = parseInt(n, 10);
  if (isNaN(id)) return {};
  return { chainId: id, network: getChainConfig(id).network };
}

export const VALID_SYNC_MODES = new Set(['full', 'snap', 'fast', 'minimal']);
export const VALID_GC_MODES = new Set(['full', 'archive']);
export const VALID_STATE_SCHEMES = new Set(['hash', 'path']);

/** Validate and normalise a sync-info string field; returns undefined for unknown/absent values. */
export function validSyncField(value: string | undefined, allowed: ReadonlySet<string>): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  return allowed.has(v) ? v : undefined;
}

/** Parse client_type from a geth node-version string */
function parseClientType(nodeStr?: string): string {
  if (!nodeStr) return 'geth';
  const lower = nodeStr.toLowerCase();
  if (lower.includes('nethermind')) return 'nethermind';
  if (lower.includes('erigon')) return 'erigon';
  if (lower.includes('reth')) return 'reth';
  return 'geth';
}

// =============================================================================
// Payload → normalised record
// =============================================================================

export function mapHello(payload: HelloPayload): EthstatsNodeRecord {
  const net = mapNetwork(payload.info?.net);
  const nodeStr = payload.info?.node || '';
  const clientStr = payload.info?.client || '';
  return {
    name: payload.id,
    ...net,
    clientVersion: nodeStr || clientStr || undefined,
    clientType: parseClientType(nodeStr || clientStr),
    coinbase: ownCoinbase(payload.info?.coinbase),
    syncMode: validSyncField(payload.info?.syncMode, VALID_SYNC_MODES),
    gcMode: validSyncField(payload.info?.gcMode, VALID_GC_MODES),
    stateScheme: validSyncField(payload.info?.stateScheme, VALID_STATE_SCHEMES),
  };
}

/** A node with no etherbase reports the zero address (0x or xdc form): that is "no coinbase", not an address. */
export function ownCoinbase(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return /^(0x|xdc)0{40}$/i.test(raw) ? undefined : raw;
}

export function mapBlock(payload: BlockPayload): Partial<EthstatsNodeRecord> {
  const b = payload.block;
  if (!b) return { name: payload.id };
  const committed = payload.latestCommittedBlockInfo;
  return {
    name: payload.id,
    blockHeight: toInt(b.number),
    blockHash: b.hash || undefined,
    // #1207: the block's sealer, NOT this node's coinbase.
    miner: b.miner || undefined,
    gasUsed: toInt(b.gasUsed),
    gasLimit: toInt(b.gasLimit),
    // keep difficulty as a string — values can exceed 2^53, DB column is NUMERIC
    difficulty:
      b.difficulty === undefined || b.difficulty === null
        ? undefined
        : String(b.difficulty),
    txCount: Array.isArray(b.transactions) ? b.transactions.length : undefined,
    blockTime: toInt(b.timestamp),
    blockSizeBytes: positiveInt(b.size),
    lastCommittedNumber: toInt(committed?.number),
    lastCommittedRound: toInt(committed?.round),
    lastCommittedHash: committed?.hash || undefined,
  };
}

export function mapStats(payload: StatsPayload): Partial<EthstatsNodeRecord> {
  const s = payload.stats;
  if (!s) return { name: payload.id };
  return {
    name: payload.id,
    peerCount: toInt(s.peers),
    isSyncing: typeof s.syncing === 'boolean' ? s.syncing : undefined,
    isActive: typeof s.active === 'boolean' ? s.active : undefined,
    gasPrice: toInt(s.gasPrice),
    uptimePercent: toInt(s.uptime),
    mining: typeof s.mining === 'boolean' ? s.mining : undefined,
    nodeSizeBytes: positiveInt(s.nodeSizeBytes),
  };
}

export function mapPending(payload: PendingPayload): Partial<EthstatsNodeRecord> {
  return {
    name: payload.id,
    pendingTx: toInt(payload.stats?.pending),
  };
}

export function mapLatency(payload: LatencyPayload): Partial<EthstatsNodeRecord> {
  return {
    name: payload.id,
    latencyMs: toInt(typeof payload.latency === 'string' ? parseInt(payload.latency, 10) : payload.latency),
  };
}

// =============================================================================
// node-ping → node-pong
// =============================================================================

export interface NodePongResponse {
  clientTime: string;
  serverTime: number;
}

export function makeNodePong(payload: NodePingPayload): NodePongResponse {
  return {
    clientTime: payload.clientTime ?? '',
    serverTime: Date.now(),
  };
}

// =============================================================================
// Chain allowlist (#549)
// =============================================================================

/**
 * Chain admission for the ethstats WS.
 *
 * **Chain discovery is dynamic by default.** Any holder of a valid credential
 * — the shared ETHSTATS_WS_SECRET or a per-node api_keys key — may report any
 * chain, and it becomes visible on /stats without an allowlist edit. This is a
 * deliberate product decision: SkyNet is a public-good telemetry service for
 * an ecosystem whose chains (devnets, private nets, new testnets) appear
 * faster than a hardcoded list can track, and a curated list silently drops
 * legitimate fleets. Upstream eth-netstats behaves the same way.
 *
 * This reverses the earlier #549 default, which shipped
 * '50,51,5151,12345,5551,20118,20250,34093'. That list was observed rejecting
 * real operator nodes: three `anilchinchawale-MasterNode-*` nodes reporting
 * net 123414 were refused at hello and never appeared anywhere, and because
 * the refusal was only a server-side log line the operator could not tell a
 * rejected node from an offline one.
 *
 * ETHSTATS_ALLOWED_CHAINS is retained as an OPT-IN restriction for anyone who
 * wants a closed deployment: set it to a comma-separated list to admit only
 * those chains. Unset, empty, or '*' → admit any valid chain id.
 *
 * The trade-off, stated plainly: a leaked shared secret can now introduce a
 * phantom network on the public page, and a node with a mistyped `--networkid`
 * creates a junk chain row rather than being turned away. Mitigations that do
 * NOT re-close the door: chain ids are still range-validated below (a hostile
 * or garbage value cannot corrupt the column), and first-sighting of a chain is
 * logged at info level so new networks are observable as they appear. Operators
 * wanting the old behaviour set ETHSTATS_ALLOWED_CHAINS explicitly.
 */
export const DEFAULT_ALLOWED_CHAINS = '*';

/**
 * Upper bound for a plausible EVM chain id. EIP-155 permits very large values,
 * but `skynet.nodes.chain_id` is a BIGINT and anything beyond this is a bug or
 * an attack rather than a network. This is type-safety, not an allowlist — it
 * rejects values that cannot be a chain, never values that merely are not on a
 * curated list.
 */
export const MAX_PLAUSIBLE_CHAIN_ID = 9_007_199_254_740_991; // Number.MAX_SAFE_INTEGER

/** True when a chain id is structurally usable (positive, integral, in range). */
export function isPlausibleChainId(chainId: number | undefined): boolean {
  if (chainId === undefined) return true; // chainless rows cannot write stats_blocks anyway
  return Number.isInteger(chainId) && chainId > 0 && chainId <= MAX_PLAUSIBLE_CHAIN_ID;
}

let cachedAllowedChains: { raw: string; set: Set<number> | null } | undefined;

/**
 * Returns null for "admit any chain" (the default), otherwise the explicit
 * opt-in allowed set. An empty or whitespace-only value is treated as unset
 * rather than as "admit nothing" — a blank env var in a deploy config must not
 * silently black-hole the entire fleet.
 */
export function allowedChainIds(): Set<number> | null {
  const raw = (process.env.ETHSTATS_ALLOWED_CHAINS ?? DEFAULT_ALLOWED_CHAINS).trim();
  if (cachedAllowedChains && cachedAllowedChains.raw === raw) {
    return cachedAllowedChains.set;
  }
  let set: Set<number> | null = null;
  if (raw !== '*' && raw !== '') {
    set = new Set<number>();
    for (const part of raw.split(',')) {
      const n = parseInt(part.trim(), 10);
      if (!isNaN(n)) set.add(n);
    }
    // A non-empty value that parsed to zero usable ids is a malformed config
    // (e.g. "abc" or ",,"). Admit everything rather than nothing — failing
    // open is correct here because the credential check is the real gate and
    // failing closed would drop every node on a typo.
    if (set.size === 0) set = null;
  }
  cachedAllowedChains = { raw, set };
  return set;
}

/**
 * True when a record's chain may ingest.
 *
 * Dynamic by default: any structurally valid chain id is admitted, so a new
 * network becomes visible on /stats as soon as a credentialed node reports it.
 * The credential (shared secret or per-node key) is the gate; the chain id is
 * only range-checked so a garbage value cannot land in the column.
 *
 * If ETHSTATS_ALLOWED_CHAINS is set explicitly, it is enforced as an opt-in
 * restriction for closed deployments.
 */
export function isChainAllowed(chainId: number | undefined): boolean {
  if (!isPlausibleChainId(chainId)) return false;
  const allowed = allowedChainIds();
  if (allowed === null) return true;
  if (chainId === undefined) return true;
  return allowed.has(chainId);
}

// =============================================================================
// stats_blocks write guard
// =============================================================================

/** Blocks older than this are treated as sync-flood replays, not live blocks. */
export const MAX_BLOCK_AGE_SECONDS = 600; // 10 minutes

/**
 * Blocks timestamped further than this AHEAD of the server clock are forged
 * or hopelessly clock-skewed. R9: the age check below only looks backwards,
 * so a rogue fleet node (shared ETHSTATS_WS_SECRET) could insert blocks
 * dated next year — skewing avg-block-time windows and pinning a fake tip.
 * 30s tolerates ordinary NTP drift; XDC block time is ~2s.
 */
export const MAX_BLOCK_FUTURE_SKEW_SECONDS = 30;

/** Canonical 32-byte 0x-prefixed hash — anything else is a forged/garbage key. */
const BLOCK_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * True when the persisted connection IP is loopback (127.0.0.1 / ::1).
 * Smoke-test nodes run on the same host and must never write stats_blocks —
 * a test node once injected block 81234567/0xdeadbeef as chain-50 best_block.
 */
export function isLoopbackIp(ip?: string): boolean {
  if (!ip) return false;
  const normalized = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * Decide whether a node record is allowed to write to skynet.stats_blocks
 * (and fire the pg_notify realtime broadcast).
 *
 * A record is REJECTED when:
 *  - chainId or block hash is unknown (can't key the row)
 *  - blockHeight is 0/undefined — genesis/unsynced garbage report
 *  - blockTime is null/0/undefined — 1970 rows from unsynced nodes
 *  - blockTime is more than MAX_BLOCK_AGE_SECONDS older than the server
 *    clock — nodes catching up re-report years-old blocks and flood the
 *    table + realtime channel with historical data
 *  - blockTime is more than MAX_BLOCK_FUTURE_SKEW_SECONDS AHEAD of the
 *    server clock (R9) — the backwards age check alone let a rogue fleet
 *    node insert future-dated blocks that skew avg-block-time and pin a
 *    fake tip (which also suppresses the stale badge via blocks_fresh)
 *  - blockHash is not a canonical 0x-prefixed 32-byte hash (R9) — the row
 *    is keyed (chain_id, hash) with ON CONFLICT DO NOTHING, so a
 *    free-form hash is a guaranteed-insert forgery key
 *  - the node's persisted IP is loopback — local smoke-test nodes
 *  - the record's chain is outside the ETHSTATS_ALLOWED_CHAINS allowlist
 *    (#549 — forged chains must never render as phantom networks)
 *
 * Rejection only skips the stats_blocks insert; the skynet.nodes upsert and
 * node_metrics insert still run so the node's presence/height stay current.
 */
/**
 * Per-chain opt-in (persistBlocks) only. Every other chain, including xOne gateway chains, is
 * memory-only: its blocks go to the ws-server ring over NOTIFY and never to stats_blocks, so fast
 * chains (0.3 s blocks, ~12k blocks/hour) add no per-block rows. Head-block columns fall back to
 * the node's own reported block (STATS_NODES_SQL COALESCE).
 */
export function shouldPersistBlocks(chainId: number): boolean {
  return getChainConfig(chainId).persistBlocks === true;
}

export function shouldRecordStatsBlock(
  rec: Partial<EthstatsNodeRecord> & { name: string },
  nowMs: number = Date.now()
): boolean {
  if (rec.chainId === undefined || !rec.blockHash) return false;
  if (!isChainAllowed(rec.chainId)) return false; // #549 forged chain
  if (!BLOCK_HASH_RE.test(rec.blockHash)) return false; // R9 forgery key
  if (!rec.blockHeight) return false; // 0 or undefined
  if (!rec.blockTime) return false;   // 0, null or undefined
  if (isLoopbackIp(rec.nodeIp)) return false;
  const ageSeconds = nowMs / 1000 - rec.blockTime;
  if (ageSeconds > MAX_BLOCK_AGE_SECONDS) return false;
  if (ageSeconds < -MAX_BLOCK_FUTURE_SKEW_SECONDS) return false; // R9 future-dated
  return true;
}

// =============================================================================
// Per-node block propagation latency (#750)
// =============================================================================

/**
 * Upper bound for a plausible seal→import delay. Matches the stats_blocks
 * write guard: shouldRecordStatsBlock already rejects blocks older than
 * MAX_BLOCK_AGE_SECONDS, so anything above this is a sync-flood replay that
 * never reaches the insert — the check is defence-in-depth.
 */
export const MAX_PROPAGATION_MS = MAX_BLOCK_AGE_SECONDS * 1000;

/**
 * Seal→import delay in ms for a block a node just reported.
 *
 * blockTimeSec is the block's sealed timestamp (unix seconds, node-reported);
 * nowMs is the server wall-clock receive time. Returns null when the delay is
 * not recordable (missing timestamp, or older than MAX_PROPAGATION_MS — a
 * replay, not propagation). Small negative values (NTP drift / the 30s
 * future-skew tolerance in the stats-block guard) clamp to 0.
 */
export function computePropagationMs(
  blockTimeSec: number | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!blockTimeSec) return null;
  const ms = nowMs - blockTimeSec * 1000;
  if (ms > MAX_PROPAGATION_MS) return null;
  return Math.max(0, Math.round(ms));
}

// =============================================================================
// stats_node_update realtime notify throttle (RT-SERVER-1)
// =============================================================================

/**
 * Node-level updates (stats: peers/uptime/mining/gasPrice; pending: tx count;
 * latency) arrive continuously and should reach browsers faster than the
 * 10s ws-server broadcast tick. upsertEthstatsNode fires
 * pg_notify('stats_node_update', <node name>) for those events (the caller
 * marks them via opts.nodeUpdate; block events already have the stats_block
 * path), throttled to at most one notify per node per
 * NODE_UPDATE_NOTIFY_THROTTLE_MS so a chatty fleet cannot turn the notify
 * channel into a query storm (the ws-server re-queries v_stats_nodes on
 * every wake).
 */
export const NODE_UPDATE_NOTIFY_THROTTLE_MS = 5000;

/**
 * The throttle map is keyed by node name — node-reported, therefore hostile
 * input: a rogue fleet node (shared ETHSTATS_WS_SECRET) could hello with an
 * unbounded stream of forged names to grow the map forever, so it is
 * hard-capped and pruned.
 */
const NODE_UPDATE_NOTIFY_MAP_CAP = 5000;

const lastNodeUpdateNotifyAt = new Map<string, number>();

/**
 * Returns true (and records the fire time) when a stats_node_update notify
 * may be sent for this node now; false while inside the throttle window.
 */
export function shouldNotifyNodeUpdate(
  nodeName: string,
  nowMs: number = Date.now()
): boolean {
  const last = lastNodeUpdateNotifyAt.get(nodeName);
  if (last !== undefined && nowMs - last < NODE_UPDATE_NOTIFY_THROTTLE_MS) {
    return false;
  }
  lastNodeUpdateNotifyAt.set(nodeName, nowMs);
  if (lastNodeUpdateNotifyAt.size > NODE_UPDATE_NOTIFY_MAP_CAP) {
    for (const [key, at] of lastNodeUpdateNotifyAt) {
      if (nowMs - at >= NODE_UPDATE_NOTIFY_THROTTLE_MS) {
        lastNodeUpdateNotifyAt.delete(key);
      }
    }
    if (lastNodeUpdateNotifyAt.size > NODE_UPDATE_NOTIFY_MAP_CAP) {
      // Hard bound: still over cap after pruning expired entries (forged-name
      // churn) — drop everything rather than grow without limit.
      lastNodeUpdateNotifyAt.clear();
      lastNodeUpdateNotifyAt.set(nodeName, nowMs);
    }
  }
  return true;
}

// =============================================================================
// DB upsert
// =============================================================================

/**
 * Signature of the node state whose change is written to node_metrics at once.
 * Everything else an ethstats node reports (block height/hash, gas, tx counts,
 * peer and pending counts, latency) changes every block and is only sampled:
 * ethstats-server writes at most one row per node per sample interval unless
 * this signature changed. The live values are always current in skynet.nodes;
 * node_metrics is the time series. Writing a row per block per node was ~63
 * rows/s and 25 GB per 7 days (~0.8 KB a row with indexes) on 2026-10-25.
 */
export function metricsSignature(
  rec: Partial<EthstatsNodeRecord> & { name: string }
): string {
  return JSON.stringify([
    rec.isSyncing ?? null,
    rec.clientType ?? null,
    rec.clientVersion ?? null,
  ]);
}

/**
 * Upsert a node and insert a metrics row.
 *
 * Mirrors the heartbeat route's auto-create path exactly:
 *  - skynet.nodes ON CONFLICT (name, chain_id) DO UPDATE ... (migration 035;
 *    NULL chain_id falls back to the partial-index target (name) WHERE
 *    chain_id IS NULL, since Postgres never conflicts on NULL)
 *  - skynet.node_metrics INSERT
 *
 * Pool is injected so tests don't need a real DB.
 */
export async function upsertEthstatsNode(
  pool: Pool,
  rec: Partial<EthstatsNodeRecord> & { name: string },
  /** injectable clock (ms) — tests pass a fixed value for determinism */
  nowMs: number = Date.now(),
  /**
   * skipMetrics: upsert nodes (presence/last_seen) but write no metrics row.
   * nodeUpdate: this upsert carries a node-level stats/pending/latency event
   * (RT-SERVER-1) — fire a throttled pg_notify('stats_node_update', name) so
   * the ws-server pushes the nodes channel immediately instead of waiting
   * for the 10s tick. Block events must NOT set this (the stats_block
   * notify below already covers them).
   * recordPropagation (#750): this upsert carries a live 'block' event —
   * record the seal→import delay in skynet.block_propagation using nowMs as
   * the receive time. Only the block-event path may set this: for merged
   * stats/pending/latency upserts nowMs is NOT the block import time.
   */
  opts: { skipMetrics?: boolean; nodeUpdate?: boolean; recordPropagation?: boolean } = {}
): Promise<void> {
  // ─── 1. Upsert node ────────────────────────────────────────────────────────
  // Conflict target (#544, migration 035): (name, chain_id) — one row per
  // name PER CHAIN, so cross-chain name reuse no longer flaps a single row.
  // chain_id NULL never matches a UNIQUE conflict in Postgres, so chainless
  // records use the partial-index target instead (same single-row semantics).
  // Only update fields present in rec (COALESCE keeps existing values).
  const conflictTarget =
    rec.chainId == null
      ? 'ON CONFLICT (name) WHERE chain_id IS NULL DO UPDATE SET'
      : 'ON CONFLICT (name, chain_id) DO UPDATE SET';
  await pool.query(
    `INSERT INTO skynet.nodes
       (name, host, role, network, chain_id, client_type, client_version,
        coinbase, block_height, block_hash, peer_count, is_syncing,
        status, is_active, last_seen, last_heartbeat,
        uptime_percent, mining, pending_tx,
        last_committed_number, last_committed_round, last_committed_hash,
        node_ip, sync_mode, gc_mode, state_scheme,
        block_size_bytes, datadir_bytes, datadir_measured_at)
     VALUES
       ($1,  '',  'fullnode',
        $2, $3, $4, $5,
        $6, $7, $8, $9, $10,
        CASE WHEN $11 THEN 'active' ELSE 'inactive' END,
        $11, NOW(), NOW(),
        $12, $13, $14,
        $15, $16, $17,
        $18, $19, $20, $21,
        $22, $23, CASE WHEN $23::bigint IS NULL THEN NULL ELSE NOW() END)
     ${conflictTarget}
       network         = COALESCE($2,  skynet.nodes.network),
       chain_id        = COALESCE($3,  skynet.nodes.chain_id),
       client_type     = COALESCE($4,  skynet.nodes.client_type),
       client_version  = COALESCE($5,  skynet.nodes.client_version),
       coinbase        = COALESCE($6,  skynet.nodes.coinbase),
       block_height    = COALESCE($7,  skynet.nodes.block_height),
       block_hash      = COALESCE($8,  skynet.nodes.block_hash),
       peer_count      = COALESCE($9,  skynet.nodes.peer_count),
       is_syncing      = COALESCE($10, skynet.nodes.is_syncing),
       status          = CASE WHEN $11 THEN 'active' ELSE skynet.nodes.status END,
       is_active       = CASE WHEN $11 THEN true     ELSE skynet.nodes.is_active END,
       last_seen       = NOW(),
       last_heartbeat  = CASE WHEN $11 THEN NOW() ELSE skynet.nodes.last_heartbeat END,
       uptime_percent        = COALESCE($12, skynet.nodes.uptime_percent),
       mining                = COALESCE($13, skynet.nodes.mining),
       pending_tx            = COALESCE($14, skynet.nodes.pending_tx),
       last_committed_number = COALESCE($15, skynet.nodes.last_committed_number),
       last_committed_round  = COALESCE($16, skynet.nodes.last_committed_round),
       last_committed_hash   = COALESCE($17, skynet.nodes.last_committed_hash),
       node_ip               = COALESCE($18, skynet.nodes.node_ip),
       sync_mode             = COALESCE($19, skynet.nodes.sync_mode),
       gc_mode               = COALESCE($20, skynet.nodes.gc_mode),
       state_scheme          = COALESCE($21, skynet.nodes.state_scheme),
       block_size_bytes      = COALESCE($22, skynet.nodes.block_size_bytes),
       datadir_bytes         = COALESCE($23, skynet.nodes.datadir_bytes),
       datadir_measured_at   = CASE WHEN $23::bigint IS NULL THEN skynet.nodes.datadir_measured_at ELSE NOW() END`,
    [
      rec.name,
      rec.network ?? null,
      rec.chainId ?? null,
      rec.clientType ?? null,
      rec.clientVersion ?? null,
      rec.coinbase ?? null,
      rec.blockHeight ?? null,
      rec.blockHash ?? null,
      rec.peerCount ?? null,
      rec.isSyncing ?? null,
      rec.isActive ?? false,
      rec.uptimePercent ?? null,
      rec.mining ?? null,
      rec.pendingTx ?? null,
      rec.lastCommittedNumber ?? null,
      rec.lastCommittedRound ?? null,
      rec.lastCommittedHash ?? null,
      rec.nodeIp ?? null,
      rec.syncMode ?? null,
      rec.gcMode ?? null,
      rec.stateScheme ?? null,
      rec.blockSizeBytes ?? null,
      rec.nodeSizeBytes ?? null,
    ]
  );

  // ─── 2. Resolve the node UUID ───────────────────────────────────────────────
  // Scoped to (name, chain_id) post-035: the same name may exist on several
  // chains. IS NOT DISTINCT FROM matches NULL chain_id correctly.
  const idRes = await pool.query<{ id: string }>(
    'SELECT id FROM skynet.nodes WHERE name = $1 AND chain_id IS NOT DISTINCT FROM $2',
    [rec.name, rec.chainId ?? null]
  );
  if (idRes.rows.length === 0) return; // should not happen after upsert
  const nodeId = idRes.rows[0]?.id;
  if (!nodeId) return;

  // ─── 3. Insert metrics row ──────────────────────────────────────────────────
  // Only insert if there is at least one real metric value in rec.
  const hasMetric =
    rec.blockHeight !== undefined ||
    rec.peerCount !== undefined ||
    rec.isSyncing !== undefined ||
    rec.latencyMs !== undefined ||
    rec.pendingTx !== undefined ||
    rec.gasUsed !== undefined ||
    rec.gasLimit !== undefined ||
    rec.difficulty !== undefined ||
    rec.txCount !== undefined ||
    rec.blockTime !== undefined;

  if (hasMetric && !opts.skipMetrics) {
    await insertEthstatsRow((s, p) => pool.query(s, p), [
      nodeId,
      rec.blockHeight ?? null,
      rec.blockHash ?? null,
      rec.peerCount ?? null,
      rec.isSyncing ?? null,
      rec.clientType ?? null,
      rec.clientVersion ?? null,
      rec.latencyMs ?? null,
      rec.pendingTx ?? null,
      rec.gasPrice ?? null,
      rec.gasUsed ?? null,
      rec.gasLimit ?? null,
      rec.difficulty ?? null,
      rec.txCount ?? null,
      rec.blockTime ?? null,
    ]);
  }

  // ─── 4. Record the block in stats_blocks ────────────────────────────────────
  // Gated by shouldRecordStatsBlock: sync-flood replays (old blockTime),
  // genesis/1970 garbage (0/null height/time) and loopback test nodes are
  // rejected here so they never reach the table or the realtime broadcast.
  // ON CONFLICT DO NOTHING so a replayed block never overwrites first_seen_at.
  // RETURNING + pg_notify: exactly one 'stats_block' notification per genuinely
  // new block (replays from other nodes conflict and notify nothing) — the
  // ws-server LISTENs on this channel to push realtime updates instead of
  // waiting for the 10s broadcast tick.
  // persistBlocks (lib/chains.ts): default false. Off → write NO per-block
  // rows; the live block-per-node is already in skynet.nodes (section 1) and
  // the recent-blocks ticker/charts are served from the ws-server's in-memory
  // ring, fed by the stats_block_live NOTIFY below. On → the historical
  // analytics (forks, sealing, benchmarks, chain-tip-age) need the table.
  const persistBlocks = rec.chainId != null && shouldPersistBlocks(rec.chainId);

  if (shouldRecordStatsBlock(rec, nowMs)) {
    if (persistBlocks) {
      const inserted = await pool.query(
        `INSERT INTO skynet.stats_blocks
           (chain_id, number, hash, miner, tx_count, gas_used, gas_limit,
            difficulty, block_ts)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9))
         ON CONFLICT (chain_id, hash) DO NOTHING
         RETURNING chain_id`,
        [
          rec.chainId,
          rec.blockHeight ?? null,
          rec.blockHash,
          rec.miner ?? null,
          rec.txCount ?? null,
          rec.gasUsed ?? null,
          rec.gasLimit ?? null,
          rec.difficulty ?? null,
          rec.blockTime ?? null,
        ]
      );
      if (inserted.rowCount && inserted.rowCount > 0) {
        await pool.query(`SELECT pg_notify('stats_block', $1)`, [String(rec.chainId)]);
      }
    } else {
      // Memory-only chain: no stats_blocks row. Hand the block straight to the
      // ws-server's in-memory ring over NOTIFY so the recent-blocks ticker and
      // mini charts update in realtime with zero per-block DB rows. Compact
      // keys keep the payload well under pg_notify's 8000-byte limit; the
      // ws-server dedupes replays from multiple nodes by block number.
      const payload = JSON.stringify({
        c: rec.chainId,
        n: rec.blockHeight ?? null,
        h: rec.blockHash,
        m: rec.miner ?? null,
        diff: rec.difficulty ?? null,
        tx: rec.txCount ?? null,
        gu: rec.gasUsed ?? null,
        bt: rec.blockTime ?? null,
        fs: Math.floor(nowMs / 1000),
      });
      await pool.query(`SELECT pg_notify('stats_block_live', $1)`, [payload]);

      // Advance-only per-chain tip heartbeat (one row/chain, migration 299):
      // the stalled-banner, chain-tip route and v_stats_network.blocks_fresh
      // read liveness/tip-age from here for memory-only chains, since they have
      // no stats_blocks rows. WHERE EXCLUDED.number > … makes replays and
      // out-of-order reports from multiple nodes cheap no-ops. block_period_ms
      // is the last inter-block interval (consecutive, positive, <= 2 min),
      // computed against the previous stored tip.
      await pool.query(
        `INSERT INTO skynet.chain_tip (chain_id, number, hash, block_ts, block_period_ms, updated_at)
         VALUES ($1, $2, $3, to_timestamp($4), NULL, now())
         ON CONFLICT (chain_id) DO UPDATE SET
           block_period_ms = CASE
             WHEN EXCLUDED.number = skynet.chain_tip.number + 1
              AND skynet.chain_tip.block_ts IS NOT NULL
              AND EXCLUDED.block_ts > skynet.chain_tip.block_ts
              AND EXCLUDED.block_ts - skynet.chain_tip.block_ts <= INTERVAL '120 seconds'
             THEN EXTRACT(EPOCH FROM (EXCLUDED.block_ts - skynet.chain_tip.block_ts)) * 1000
             ELSE skynet.chain_tip.block_period_ms END,
           number = EXCLUDED.number,
           hash = EXCLUDED.hash,
           block_ts = EXCLUDED.block_ts,
           updated_at = now()
         WHERE EXCLUDED.number > skynet.chain_tip.number`,
        [rec.chainId, rec.blockHeight ?? null, rec.blockHash, rec.blockTime ?? null]
      );
    }
  }

  // ─── 4b. Per-node propagation latency (#750) ────────────────────────────────
  // Live block events only (opts.recordPropagation — see the opts doc). One
  // row per (node, chain, block); ON CONFLICT DO NOTHING so the FIRST report
  // keeps the earliest import time and replays/duplicates are cheap no-ops.
  // Reuses the stats_blocks guard so sync-flood replays, forged hashes and
  // loopback test nodes never reach the table.
  if (persistBlocks && opts.recordPropagation && shouldRecordStatsBlock(rec, nowMs)) {
    const propagationMs = computePropagationMs(rec.blockTime, nowMs);
    if (propagationMs !== null) {
      await pool.query(
        `INSERT INTO skynet.block_propagation
           (node_id, chain_id, block_number, block_hash, sealed_at,
            received_at, propagation_ms)
         VALUES ($1, $2, $3, $4, to_timestamp($5), to_timestamp($6), $7)
         ON CONFLICT (node_id, chain_id, block_number) DO NOTHING`,
        [
          nodeId,
          rec.chainId,
          rec.blockHeight ?? null,
          rec.blockHash,
          rec.blockTime ?? null,
          nowMs / 1000,
          propagationMs,
        ]
      );
    }
  }

  // ─── 5. Realtime node-update notify (RT-SERVER-1) ────────────────────────────
  // Node-level stats/pending/latency events only (the caller marks them via
  // opts.nodeUpdate). Throttled per node by shouldNotifyNodeUpdate so a chatty
  // fleet cannot storm the channel. The payload is the node name — the
  // ws-server ignores it (it rebroadcasts the whole nodes channel), but it
  // is parameterized ($1) and capped because node names are node-reported
  // input and pg_notify payloads are limited to 8000 bytes.
  if (opts.nodeUpdate && shouldNotifyNodeUpdate(rec.name, nowMs)) {
    await pool.query(`SELECT pg_notify('stats_node_update', $1)`, [
      rec.name.slice(0, 200),
    ]);
  }
}
