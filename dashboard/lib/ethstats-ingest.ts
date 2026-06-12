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
  coinbase?: string;
  blockHeight?: number;
  blockHash?: string;
  peerCount?: number;
  isSyncing?: boolean;
  isActive?: boolean;
  pendingTx?: number;
  gasPrice?: number;
  uptime?: number;
  mining?: boolean;
  /** rpc latency in ms */
  latencyMs?: number;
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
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

/** Map ethstats net string → { chainId, network } */
function mapNetwork(net: string | undefined): { chainId?: number; network?: string } {
  if (!net) return {};
  const n = net.trim();
  if (n === '50') return { chainId: 50, network: 'mainnet' };
  if (n === '51') return { chainId: 51, network: 'apothem' };
  const id = parseInt(n, 10);
  return { chainId: isNaN(id) ? undefined : id, network: undefined };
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
    coinbase: payload.info?.coinbase || undefined,
  };
}

export function mapBlock(payload: BlockPayload): Partial<EthstatsNodeRecord> {
  const b = payload.block;
  if (!b) return { name: payload.id };
  return {
    name: payload.id,
    blockHeight: toInt(b.number),
    blockHash: b.hash || undefined,
    coinbase: b.miner || undefined,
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
    uptime: toInt(s.uptime),
    mining: typeof s.mining === 'boolean' ? s.mining : undefined,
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
// DB upsert
// =============================================================================

/**
 * Upsert a node and insert a metrics row.
 *
 * Mirrors the heartbeat route's auto-create path exactly:
 *  - skynet.nodes ON CONFLICT (name) DO UPDATE ...
 *  - skynet.node_metrics INSERT
 *
 * Pool is injected so tests don't need a real DB.
 */
export async function upsertEthstatsNode(
  pool: Pool,
  rec: Partial<EthstatsNodeRecord> & { name: string }
): Promise<void> {
  // ─── 1. Upsert node ────────────────────────────────────────────────────────
  // Conflict target: (name) — matches heartbeat route's name-based upsert path.
  // Only update fields present in rec (COALESCE keeps existing values).
  await pool.query(
    `INSERT INTO skynet.nodes
       (name, host, role, network, chain_id, client_type, client_version,
        coinbase, block_height, block_hash, peer_count, is_syncing,
        status, is_active, last_seen, last_heartbeat)
     VALUES
       ($1,  '',  'fullnode',
        $2, $3, $4, $5,
        $6, $7, $8, $9, $10,
        CASE WHEN $11 THEN 'active' ELSE 'inactive' END,
        $11, NOW(), NOW())
     ON CONFLICT (name) DO UPDATE SET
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
       last_heartbeat  = CASE WHEN $11 THEN NOW() ELSE skynet.nodes.last_heartbeat END`,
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
    ]
  );

  // ─── 2. Resolve the node UUID ───────────────────────────────────────────────
  const idRes = await pool.query<{ id: string }>(
    'SELECT id FROM skynet.nodes WHERE name = $1',
    [rec.name]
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
    rec.pendingTx !== undefined;

  if (!hasMetric) return;

  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, is_syncing,
        client_type, client_version, rpc_latency_ms, tx_pool_pending,
        gas_price, collected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())`,
    [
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
    ]
  );
}
