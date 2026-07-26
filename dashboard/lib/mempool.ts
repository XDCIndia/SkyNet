/**
 * Mempool transaction lifecycle tracking (#492).
 *
 * Samples `txpool_content` from the network RPC endpoint, upserts observed
 * transactions into skynet.mempool_txs, and classifies lifecycle transitions:
 *
 *   pending -> stuck    (still in pool after N samples / M minutes)
 *   pending -> mined    (vanished from pool, eth_getTransactionReceipt found)
 *   pending -> dropped  (vanished from pool, no receipt)
 *
 * Pure classifier/parser functions are exported for unit tests; the DB- and
 * RPC-touching orchestration lives in sampleMempool(). Everything degrades
 * gracefully: a failing RPC yields { ok: false } and leaves prior rows intact.
 */

import { query, queryAll } from './db';
import { getRpcUrl, type XdcNetwork } from './rpc';
import { chainIdForNetwork } from './chain-id';

export type MempoolTxStatus = 'pending' | 'stuck' | 'mined' | 'dropped';

export interface SampledTx {
  hash: string;
  from: string | null;
  nonce: number | null;
  gasPriceWei: string | null;
}

export interface OpenTxRow {
  tx_hash: string;
  status: MempoolTxStatus;
  seen_count: number;
  first_seen_at: string;
}

// ---------------------------------------------------------------------------
// Tuning (env-overridable)
// ---------------------------------------------------------------------------

/** Max tx hashes upserted per sample — bounds DB writes on congested pools. */
export const MEMPOOL_MAX_TRACKED = parseInt(process.env.MEMPOOL_MAX_TRACKED || '200', 10);
/** A tx seen at least this many consecutive samples is stuck. */
export const MEMPOOL_STUCK_MIN_SAMPLES = parseInt(process.env.MEMPOOL_STUCK_MIN_SAMPLES || '5', 10);
/** …or older than this, whichever comes first. */
export const MEMPOOL_STUCK_MIN_AGE_MS = parseInt(process.env.MEMPOOL_STUCK_MIN_AGE_MS || String(10 * 60 * 1000), 10);
/** Receipt lookups per sample for vanished txs (the rest wait for next cycle). */
export const MEMPOOL_RECEIPT_LOOKUP_LIMIT = parseInt(process.env.MEMPOOL_RECEIPT_LOOKUP_LIMIT || '25', 10);
/** Terminal rows (mined/dropped) are purged after this long. */
const RETENTION_DAYS = 7;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** Normalize a node-reported tx hash; null when malformed (hostile input guard). */
export function normalizeTxHash(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return HASH_RE.test(value) ? value.toLowerCase() : null;
}

/** Normalize a node-reported address; null when malformed. */
export function normalizeFromAddr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return ADDR_RE.test(value) ? value.toLowerCase() : null;
}

/** Parse a quantity that node variants report as hex ("0x1a") or decimal ("26"). */
export function parseQuantity(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (/^0x[0-9a-fA-F]+$/.test(v)) return parseInt(v, 16);
  if (/^[0-9]+$/.test(v)) return parseInt(v, 10);
  return null;
}

/** Wei values can exceed Number.MAX_SAFE_INTEGER — keep as decimal string. */
export function parseWei(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (/^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v).toString(10);
  if (/^[0-9]+$/.test(v)) return v;
  return null;
}

/**
 * Parse geth/XDC `txpool_content` into a flat, capped list of txs.
 *
 * Expected shape (both pending and queued sections):
 *   { pending: { "0xfrom…": { "0x9"|"9": { hash, from, nonce, gasPrice, … } } } }
 *
 * Node API variants handled: nonce keys as hex or decimal strings, tx-level
 * nonce/gasPrice as hex or decimal, missing hash (skipped), non-object
 * sections (ignored).
 */
export function parseTxpoolContent(raw: unknown, cap: number = MEMPOOL_MAX_TRACKED): SampledTx[] {
  const out: SampledTx[] = [];
  if (!raw || typeof raw !== 'object') return out;

  const seen = new Set<string>();
  for (const section of ['pending', 'queued'] as const) {
    const byAccount = (raw as Record<string, unknown>)[section];
    if (!byAccount || typeof byAccount !== 'object') continue;

    for (const [account, nonceMap] of Object.entries(byAccount as Record<string, unknown>)) {
      if (!nonceMap || typeof nonceMap !== 'object') continue;

      for (const [nonceKey, tx] of Object.entries(nonceMap as Record<string, unknown>)) {
        if (out.length >= cap) return out;
        if (!tx || typeof tx !== 'object') continue;

        const t = tx as Record<string, unknown>;
        const hash = normalizeTxHash(t.hash);
        if (!hash || seen.has(hash)) continue;
        seen.add(hash);

        out.push({
          hash,
          from: normalizeFromAddr(t.from) ?? normalizeFromAddr(account),
          nonce: parseQuantity(t.nonce) ?? parseQuantity(nonceKey),
          gasPriceWei: parseWei(t.gasPrice ?? t.gas_price),
        });
      }
    }
  }
  return out;
}

export interface StuckThresholds {
  minSamples: number;
  minAgeMs: number;
}

/**
 * Classify a tx still present in the pool: stuck once it has survived
 * minSamples consecutive samples or minAgeMs since first sighting.
 */
export function classifyPresentTx(
  tx: { seenCount: number; firstSeenAtMs: number },
  nowMs: number,
  thresholds: StuckThresholds = { minSamples: MEMPOOL_STUCK_MIN_SAMPLES, minAgeMs: MEMPOOL_STUCK_MIN_AGE_MS }
): 'pending' | 'stuck' {
  if (tx.seenCount >= thresholds.minSamples) return 'stuck';
  if (nowMs - tx.firstSeenAtMs >= thresholds.minAgeMs) return 'stuck';
  return 'pending';
}

/**
 * Classify a tx that vanished from the pool: mined when a receipt with a
 * block number exists, dropped otherwise.
 */
export function classifyAbsentTx(
  receipt: { blockNumber?: unknown; status?: unknown } | null
): 'mined' | 'dropped' {
  const block = receipt ? parseQuantity(receipt.blockNumber) : null;
  return block !== null && block > 0 ? 'mined' : 'dropped';
}

export interface AgeBucket {
  label: string;
  minMs: number;
  maxMs: number | null; // null = overflow bucket
  count: number;
}

export const AGE_BUCKETS: Array<Omit<AgeBucket, 'count'>> = [
  { label: '<1m', minMs: 0, maxMs: 60_000 },
  { label: '1-5m', minMs: 60_000, maxMs: 300_000 },
  { label: '5-15m', minMs: 300_000, maxMs: 900_000 },
  { label: '15-60m', minMs: 900_000, maxMs: 3_600_000 },
  { label: '>1h', minMs: 3_600_000, maxMs: null },
];

/** Bucket tx ages (ms) into the fixed histogram used by the summary API + UI. */
export function buildAgeHistogram(agesMs: number[]): AgeBucket[] {
  const buckets = AGE_BUCKETS.map((b) => ({ ...b, count: 0 }));
  for (const age of agesMs) {
    if (!Number.isFinite(age) || age < 0) continue;
    const bucket = buckets.find((b) => age >= b.minMs && (b.maxMs === null || age < b.maxMs));
    if (bucket) bucket.count++;
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// RPC + DB orchestration
// ---------------------------------------------------------------------------

interface RPCResponse {
  result?: unknown;
  error?: { code: number; message: string };
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[] = []): Promise<unknown> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data: RPCResponse = await res.json();
    if (data.error) {
      console.warn(`[Mempool] RPC ${method} error: ${data.error.message}`);
      return null;
    }
    return data.result ?? null;
  } catch (error) {
    console.warn(`[Mempool] RPC ${method} failed:`, error instanceof Error ? error.message : error);
    return null;
  }
}

export interface MempoolSampleResult {
  ok: boolean;
  network: XdcNetwork;
  chainId: number;
  sampled: number;
  tracked: number;
  stuck: number;
  mined: number;
  dropped: number;
  error?: string;
}

/**
 * Take one txpool sample for a network and advance every tracked tx's
 * lifecycle. Safe to call from cron; never throws on RPC/DB trouble.
 */
export async function sampleMempool(network: XdcNetwork): Promise<MempoolSampleResult> {
  const chainId = chainIdForNetwork(network) ?? 50;
  const base: MempoolSampleResult = {
    ok: false, network, chainId, sampled: 0, tracked: 0, stuck: 0, mined: 0, dropped: 0,
  };

  const raw = await rpcCall(getRpcUrl(network), 'txpool_content');
  if (raw === null) {
    return { ...base, error: 'txpool_content unavailable' };
  }

  const txs = parseTxpoolContent(raw);
  const presentHashes = new Set(txs.map((t) => t.hash));

  // 1. Upsert currently-pooled txs (bounded by MEMPOOL_MAX_TRACKED via parser cap).
  for (const tx of txs) {
    await query(
      `INSERT INTO skynet.mempool_txs
         (tx_hash, chain_id, from_addr, nonce, gas_price_wei, status, seen_count, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', 1, NOW(), NOW())
       ON CONFLICT (tx_hash, chain_id) DO UPDATE SET
         last_seen_at = NOW(),
         seen_count = skynet.mempool_txs.seen_count + 1,
         from_addr = EXCLUDED.from_addr,
         nonce = EXCLUDED.nonce,
         gas_price_wei = EXCLUDED.gas_price_wei,
         -- a dropped tx that reappears restarts as pending; mined stays mined
         status = CASE
           WHEN skynet.mempool_txs.status = 'mined' THEN 'mined'
           ELSE 'pending'
         END`,
      [tx.hash, chainId, tx.from, tx.nonce, tx.gasPriceWei]
    );
  }

  // 2. Mark stuck among present txs using the pure classifier per row.
  const openRows = await queryAll<OpenTxRow>(
    `SELECT tx_hash, status, seen_count, first_seen_at
     FROM skynet.mempool_txs
     WHERE chain_id = $1 AND status IN ('pending', 'stuck')`,
    [chainId]
  );

  const nowMs = Date.now();
  const stuckHashes: string[] = [];
  for (const row of openRows) {
    if (!presentHashes.has(row.tx_hash)) continue;
    const status = classifyPresentTx(
      { seenCount: row.seen_count, firstSeenAtMs: new Date(row.first_seen_at).getTime() },
      nowMs
    );
    if (status === 'stuck' && row.status !== 'stuck') stuckHashes.push(row.tx_hash);
  }
  if (stuckHashes.length > 0) {
    await query(
      `UPDATE skynet.mempool_txs
       SET status = 'stuck', status_updated_at = NOW()
       WHERE chain_id = $1 AND status = 'pending' AND tx_hash = ANY($2::text[])`,
      [chainId, stuckHashes]
    );
  }

  // 3. Absent open txs: receipt lookup (capped) decides mined vs dropped.
  const absent = openRows.filter((r) => !presentHashes.has(r.tx_hash));
  const toCheck = absent.slice(0, MEMPOOL_RECEIPT_LOOKUP_LIMIT);
  let mined = 0;
  let dropped = 0;
  if (toCheck.length > 0) {
    const rpcUrl = getRpcUrl(network);
    const receipts = await Promise.all(
      toCheck.map((r) =>
        rpcCall(rpcUrl, 'eth_getTransactionReceipt', [r.tx_hash]) as Promise<{
          blockNumber?: unknown;
        } | null>
      )
    );
    for (let i = 0; i < toCheck.length; i++) {
      const row = toCheck[i]!;
      const receipt = receipts[i] ?? null;
      const outcome = classifyAbsentTx(receipt);
      if (outcome === 'mined') {
        const block = parseQuantity(receipt?.blockNumber);
        await query(
          `UPDATE skynet.mempool_txs
           SET status = 'mined', included_block = $3, status_updated_at = NOW()
           WHERE tx_hash = $1 AND chain_id = $2 AND status IN ('pending', 'stuck')`,
          [row.tx_hash, chainId, block]
        );
        mined++;
      } else {
        await query(
          `UPDATE skynet.mempool_txs
           SET status = 'dropped', status_updated_at = NOW()
           WHERE tx_hash = $1 AND chain_id = $2 AND status IN ('pending', 'stuck')`,
          [row.tx_hash, chainId]
        );
        dropped++;
      }
    }
  }

  // 4. Retention: purge old terminal rows.
  await query(
    `DELETE FROM skynet.mempool_txs
     WHERE status IN ('mined', 'dropped')
       AND status_updated_at < NOW() - INTERVAL '1 day' * $1`,
    [RETENTION_DAYS]
  );

  return {
    ok: true,
    network,
    chainId,
    sampled: txs.length,
    tracked: openRows.length,
    stuck: stuckHashes.length,
    mined,
    dropped,
  };
}
