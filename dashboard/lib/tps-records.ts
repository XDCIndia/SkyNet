/**
 * Per-chain TPS record helpers — issue #1206.
 *
 * Persists the all-time peak rates in skynet.tps_records (kind = block |
 * window30 | window150) and provides the pure-math helpers used by both the
 * background job and unit tests.
 *
 * Formula:
 *   per-block rate  = block.txCount / (block.ts - parent.ts)
 *   window-N rate   = sum(txs in blocks from..to) / (ts[to] - ts[parent-of-from])
 *
 * A record is updated only when the new value exceeds the stored one, so
 * historical peaks survive empty-block periods.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

export const MAX_BLOCK_TIME_SEC = 60; // swallow gaps larger than this (same cap as benchmarks.ts)

export interface ThinBlock {
  number: number;
  timestampSec: number;
  txCount: number;
  gasUsed?: number;
  gasLimit?: number;
}

export interface TpsRecord {
  kind: 'block' | 'window30' | 'window150';
  tps: number;
  blockFrom: number;
  blockTo: number;
  txCount: number;
  seconds: number;
  blockTs: Date | null;
}

// ─── pure math ──────────────────────────────────────────────────────────────

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * Per-block TPS for `block` given its parent's timestamp. Returns null when
 * the gap is 0 or exceeds MAX_BLOCK_TIME_SEC (outlier / reorg twin).
 */
export function perBlockTps(block: ThinBlock, parentTimestampSec: number): number | null {
  const dt = block.timestampSec - parentTimestampSec;
  if (dt <= 0 || dt > MAX_BLOCK_TIME_SEC) return null;
  return round2(block.txCount / dt);
}

/**
 * Rolling-window TPS for a window of consecutive blocks.
 * `parentTimestampSec` is the timestamp of the block just before `window[0]`.
 * Returns null when the window is empty or the span is zero/invalid.
 */
export function windowTps(
  window: ThinBlock[],
  parentTimestampSec: number
): { tps: number; txCount: number; seconds: number } | null {
  if (window.length === 0) return null;
  const last = window[window.length - 1]!;
  const seconds = last.timestampSec - parentTimestampSec;
  if (seconds <= 0 || seconds > window.length * MAX_BLOCK_TIME_SEC) return null;
  const txCount = window.reduce((s, b) => s + Math.max(0, b.txCount), 0);
  return { tps: round2(txCount / seconds), txCount, seconds };
}

/**
 * Scan a sorted ascending block array and compute the best single-block,
 * best 30-block, and best 150-block TPS values.
 *
 * Returned records use the highest-TPS window found; `null` when no valid
 * interval exists. The array must be sorted ascending by block number with no
 * gaps (caller's responsibility — the job fetches exact ranges).
 */
export function computeBestTps(blocks: ThinBlock[]): {
  block: TpsRecord | null;
  window30: TpsRecord | null;
  window150: TpsRecord | null;
} {
  if (blocks.length < 2) return { block: null, window30: null, window150: null };

  let bestBlock: TpsRecord | null = null;
  let bestW30: TpsRecord | null = null;
  let bestW150: TpsRecord | null = null;

  for (let i = 1; i < blocks.length; i++) {
    const cur = blocks[i]!;
    const parent = blocks[i - 1]!;

    // per-block
    const rate = perBlockTps(cur, parent.timestampSec);
    if (rate !== null && (bestBlock === null || rate > bestBlock.tps)) {
      bestBlock = {
        kind: 'block',
        tps: rate,
        blockFrom: cur.number,
        blockTo: cur.number,
        txCount: cur.txCount,
        seconds: cur.timestampSec - parent.timestampSec,
        blockTs: new Date(cur.timestampSec * 1000),
      };
    }

    // 30-block window ending at i
    if (i >= 30) {
      const w = blocks.slice(i - 30 + 1, i + 1); // 30 blocks
      const parentOfW = blocks[i - 30]!;
      const res = windowTps(w, parentOfW.timestampSec);
      if (res && (bestW30 === null || res.tps > bestW30.tps)) {
        bestW30 = {
          kind: 'window30',
          tps: res.tps,
          blockFrom: w[0]!.number,
          blockTo: w[w.length - 1]!.number,
          txCount: res.txCount,
          seconds: res.seconds,
          blockTs: new Date(w[w.length - 1]!.timestampSec * 1000),
        };
      }
    }

    // 150-block window ending at i
    if (i >= 150) {
      const w = blocks.slice(i - 150 + 1, i + 1); // 150 blocks
      const parentOfW = blocks[i - 150]!;
      const res = windowTps(w, parentOfW.timestampSec);
      if (res && (bestW150 === null || res.tps > bestW150.tps)) {
        bestW150 = {
          kind: 'window150',
          tps: res.tps,
          blockFrom: w[0]!.number,
          blockTo: w[w.length - 1]!.number,
          txCount: res.txCount,
          seconds: res.seconds,
          blockTs: new Date(w[w.length - 1]!.timestampSec * 1000),
        };
      }
    }
  }

  return { block: bestBlock, window30: bestW30, window150: bestW150 };
}

// ─── DB helpers ─────────────────────────────────────────────────────────────

/** Read all TPS records for a chain from the DB. */
export async function getTpsRecords(chainId: number): Promise<TpsRecord[]> {
  const res = await query(
    `SELECT kind, tps, block_from, block_to, tx_count, seconds, block_ts
     FROM skynet.tps_records WHERE chain_id = $1`,
    [chainId]
  );
  return res.rows.map((r: any) => ({
    kind: r.kind as TpsRecord['kind'],
    tps: Number(r.tps),
    blockFrom: Number(r.block_from),
    blockTo: Number(r.block_to),
    txCount: Number(r.tx_count),
    seconds: Number(r.seconds),
    blockTs: r.block_ts ? new Date(r.block_ts) : null,
  }));
}

/**
 * Upsert a TPS record — only when the new value is strictly higher than the
 * currently stored one (or no row exists yet).
 */
export async function upsertTpsRecord(chainId: number, rec: TpsRecord): Promise<boolean> {
  const res = await query(
    `INSERT INTO skynet.tps_records (chain_id, kind, tps, block_from, block_to, tx_count, seconds, block_ts, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
     ON CONFLICT (chain_id, kind) DO UPDATE
       SET tps        = EXCLUDED.tps,
           block_from = EXCLUDED.block_from,
           block_to   = EXCLUDED.block_to,
           tx_count   = EXCLUDED.tx_count,
           seconds    = EXCLUDED.seconds,
           block_ts   = EXCLUDED.block_ts,
           updated_at = NOW()
     WHERE EXCLUDED.tps > skynet.tps_records.tps
     RETURNING kind`,
    [
      chainId,
      rec.kind,
      rec.tps,
      rec.blockFrom,
      rec.blockTo,
      rec.txCount,
      rec.seconds,
      rec.blockTs,
    ]
  );
  return res.rows.length > 0;
}

// ─── block scanner (used by both the job and the backfill command) ───────────

/**
 * Scan a block range from an RPC endpoint and update TPS records if any new
 * peak is found. Fetches in batches of `batchSize` to stay within RPC limits.
 *
 * Returns true when at least one record was updated.
 */
export async function scanBlockRange(
  chainId: number,
  rpcUrl: string,
  fromBlock: number,
  toBlock: number,
  batchSize = 50
): Promise<boolean> {
  // We need `fromBlock - 1` as the parent of `fromBlock`.
  const start = fromBlock - 1;
  let anyUpdated = false;

  // Accumulate a sliding window of up to 151 blocks (150 + 1 parent).
  // Process in batches to avoid giant RPC payloads.
  const buffer: ThinBlock[] = [];

  for (let batchStart = start; batchStart <= toBlock; batchStart += batchSize) {
    const batchEnd = Math.min(batchStart + batchSize - 1, toBlock);
    const fetched = await fetchBlockRange(rpcUrl, batchStart, batchEnd);
    buffer.push(...fetched);

    // Trim buffer to the last 152 blocks (max needed for 150-block window + 1 parent).
    if (buffer.length > 152) buffer.splice(0, buffer.length - 152);
  }

  if (buffer.length < 2) return false;

  const best = computeBestTps(buffer);

  for (const rec of [best.block, best.window30, best.window150]) {
    if (!rec) continue;
    try {
      const updated = await upsertTpsRecord(chainId, rec);
      if (updated) anyUpdated = true;
    } catch (err) {
      logger.error('[TpsRecords] upsert failed', { err, chainId, kind: rec.kind });
    }
  }

  return anyUpdated;
}

// ─── RPC helpers ────────────────────────────────────────────────────────────

async function fetchBlockRange(rpcUrl: string, from: number, to: number): Promise<ThinBlock[]> {
  const requests = [];
  for (let n = from; n <= to; n++) {
    requests.push({ jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: [`0x${n.toString(16)}`, false], id: n });
  }

  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requests),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) throw new Error(`RPC batch failed: HTTP ${res.status}`);
  const data = await res.json() as Array<{ id: number; result: any; error?: any }>;
  const byId = new Map(data.map((d) => [d.id, d]));

  const blocks: ThinBlock[] = [];
  for (let n = from; n <= to; n++) {
    const item = byId.get(n);
    if (!item || item.error || !item.result) continue;
    const r = item.result;
    blocks.push({
      number: parseInt(r.number, 16),
      timestampSec: parseInt(r.timestamp, 16),
      txCount: Array.isArray(r.transactions) ? r.transactions.length : parseInt(r.transactionCount ?? '0x0', 16),
      gasUsed: parseInt(r.gasUsed, 16),
      gasLimit: parseInt(r.gasLimit, 16),
    });
  }
  // sort ascending just in case
  blocks.sort((a, b) => a.number - b.number);
  return blocks;
}

/**
 * Full backfill of `fromBlock..toBlock` for a chain. Processes in windows of
 * 152 blocks (151 data + 1 parent) to bound memory and find every window peak.
 */
export async function backfillTpsRecords(
  chainId: number,
  rpcUrl: string,
  fromBlock: number,
  toBlock: number,
  batchSize = 50
): Promise<void> {
  logger.info('[TpsRecords] backfill start', { chainId, fromBlock, toBlock });

  // We need fromBlock-1 as parent.
  const start = fromBlock - 1;
  const buffer: ThinBlock[] = [];
  let processed = 0;

  for (let batchStart = start; batchStart <= toBlock; batchStart += batchSize) {
    const batchEnd = Math.min(batchStart + batchSize - 1, toBlock);
    const fetched = await fetchBlockRange(rpcUrl, batchStart, batchEnd);
    buffer.push(...fetched);

    // Evaluate windows whenever we have enough data; trim to avoid OOM.
    const best = computeBestTps(buffer);
    for (const rec of [best.block, best.window30, best.window150]) {
      if (rec) await upsertTpsRecord(chainId, rec).catch(() => {});
    }

    // Keep last 152 for overlap
    if (buffer.length > 152) buffer.splice(0, buffer.length - 152);

    processed += fetched.length;
    if (processed % 500 === 0) {
      logger.info('[TpsRecords] backfill progress', { chainId, batchEnd, processed });
    }
  }

  logger.info('[TpsRecords] backfill complete', { chainId, fromBlock, toBlock, processed });
}
