/**
 * Tx-Ordering Fairness + Proposer Censorship Detection (Issue #739)
 *
 * Samples recent blocks (eth_getBlockByNumber with full transactions) plus
 * the live txpool and records three evidence types per block proposer into
 * skynet.censorship_events (migration 170):
 *
 *   ordering_deviation — the block's actual inclusion order deviates from
 *                        the expected fee-descending order: an inversion is
 *                        a pair where a strictly lower-fee tx was placed
 *                        ahead of a higher-fee one. Flagged once the
 *                        inversion count reaches
 *                        ORDERING_DEVIATION_MIN_INVERSIONS (default 5).
 *   self_insertion     — the proposer included its own transaction ahead
 *                        of strictly higher-fee transactions (classic
 *                        self-dealing / front-running placement).
 *   censorship         — a transaction pending in the txpool was skipped
 *                        across CENSORSHIP_SKIP_THRESHOLD (default 3)
 *                        consecutive blocks by the same proposer while that
 *                        proposer included strictly lower-fee transactions.
 *                        Emits a critical alert; the threshold is
 *                        configurable via the env var.
 *
 * Pure detector functions are exported for unit tests; RPC/DB orchestration
 * lives in scanCensorship(). Everything degrades gracefully: RPC failures
 * yield { ok: false } and a missing migration 170 serves scan-only data
 * with persisted: false (no alerts, they would re-fire on every scan).
 *
 * Caveat: gas-price ordering is an approximation of "fair" ordering — XDC
 * has no protocol-level ordering rule, so events are evidence records for
 * operators, not automated slashing.
 */

import { queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { getRpcUrl, type XdcNetwork } from '@/lib/rpc';
import {
  normalizeFromAddr,
  normalizeTxHash,
  parseQuantity,
  parseTxpoolContent,
  parseWei,
} from '@/lib/mempool';
import { normalizeAddress, toXdcAddress } from '@/lib/sealing-accountability';

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

/** One transaction inside an observed block, in actual inclusion order. */
export interface BlockTx {
  /** Lowercase 0x hash. */
  hash: string;
  /** Sender, lowercase 0x form (null when unparseable). */
  from: string | null;
  /** Gas price as decimal string (null when unparseable — treated as 0). */
  gasPriceWei: string | null;
}

/** One fetched block with its proposer and full transaction list. */
export interface ObservedBlock {
  blockNumber: number;
  /** miner/coinbase, lowercase 0x form (null when unparseable). */
  proposer: string | null;
  /** Transactions in actual inclusion order. */
  txs: BlockTx[];
}

/** A pending txpool transaction considered for censorship tracking. */
export interface PendingCandidate {
  hash: string;
  from: string | null;
  gasPriceWei: string | null;
}

export type CensorshipEventType = 'ordering_deviation' | 'self_insertion' | 'censorship';

export interface CensorshipEvent {
  /** Proposer the evidence is attributed to, lowercase 0x form. */
  masternode: string;
  xdcAddress: string;
  blockNumber: number;
  eventType: CensorshipEventType;
  /** Offending/skipped tx hash; null for block-level events. */
  txHash: string | null;
  severity: 'critical' | 'warning';
  details: Record<string, unknown>;
  detectedAt?: string;
}

export interface CensorshipFilters {
  limit?: number;
  offset?: number;
  /** Exact 0x/xdc address (case-insensitive). */
  address?: string;
  eventType?: CensorshipEventType;
  sinceBlock?: number;
}

// ──────────────────────────────────────────────────────────────
// Tuning (env-overridable)
// ──────────────────────────────────────────────────────────────

/** Trailing blocks fetched per scan. */
export const CENSORSHIP_SCAN_BLOCKS = parseInt(process.env.CENSORSHIP_SCAN_BLOCKS || '10', 10);
/** Consecutive skips by one proposer before a censorship alert fires. */
export const CENSORSHIP_SKIP_THRESHOLD = parseInt(process.env.CENSORSHIP_SKIP_THRESHOLD || '3', 10);
/** Inversions needed before a block is flagged for ordering deviation. */
export const ORDERING_DEVIATION_MIN_INVERSIONS = parseInt(
  process.env.ORDERING_DEVIATION_MIN_INVERSIONS || '5',
  10,
);

// ──────────────────────────────────────────────────────────────
// Pure computation (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

/** Gas price as bigint; unknown prices are treated as zero-fee. */
function gasOf(tx: { gasPriceWei: string | null }): bigint {
  if (!tx.gasPriceWei) return 0n;
  try {
    return BigInt(tx.gasPriceWei);
  } catch {
    return 0n;
  }
}

/**
 * Expected inclusion order: fee-descending, stable on ties (earlier actual
 * position wins) so a perfectly fee-ordered block reproduces its own order.
 */
export function expectedOrder(txs: BlockTx[]): string[] {
  return txs
    .map((tx, index) => ({ tx, index }))
    .sort((a, b) => {
      const diff = gasOf(b.tx) - gasOf(a.tx);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      return a.index - b.index;
    })
    .map(({ tx }) => tx.hash);
}

export interface OrderingMetrics {
  totalTxs: number;
  /** Actual-order pairs where a strictly lower-fee tx precedes a higher-fee one. */
  inversions: number;
  /** Txs whose actual position differs from their expected fee-order position. */
  displacedTxs: number;
  /** Largest |actual - expected| position shift. */
  maxDisplacement: number;
  /** 1 = perfect fee-descending order, 0 = fully inverted. */
  fairnessScore: number;
}

/** Compare a block's actual inclusion order against fee-descending order. */
export function computeOrderingMetrics(txs: BlockTx[]): OrderingMetrics {
  const n = txs.length;
  const base: OrderingMetrics = {
    totalTxs: n,
    inversions: 0,
    displacedTxs: 0,
    maxDisplacement: 0,
    fairnessScore: 1,
  };
  if (n < 2) return base;

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (gasOf(txs[i]!) < gasOf(txs[j]!)) base.inversions++;
    }
  }

  const expected = expectedOrder(txs);
  const expectedPos = new Map(expected.map((hash, idx) => [hash, idx]));
  for (let i = 0; i < n; i++) {
    const exp = expectedPos.get(txs[i]!.hash);
    if (exp == null) continue;
    const shift = Math.abs(i - exp);
    if (shift > 0) {
      base.displacedTxs++;
      if (shift > base.maxDisplacement) base.maxDisplacement = shift;
    }
  }

  const maxInversions = (n * (n - 1)) / 2;
  base.fairnessScore = maxInversions > 0 ? 1 - base.inversions / maxInversions : 1;
  return base;
}

/**
 * Flag a block whose inclusion order deviates from fee-descending order by
 * at least `minInversions` inversion pairs. Proposer-less blocks and blocks
 * below the threshold return null.
 */
export function detectOrderingDeviation(
  block: ObservedBlock,
  minInversions: number = ORDERING_DEVIATION_MIN_INVERSIONS,
): CensorshipEvent | null {
  if (!block.proposer) return null;
  const metrics = computeOrderingMetrics(block.txs);
  if (metrics.inversions < minInversions) return null;

  return {
    masternode: block.proposer,
    xdcAddress: toXdcAddress(block.proposer),
    blockNumber: block.blockNumber,
    eventType: 'ordering_deviation',
    txHash: null,
    severity: 'warning',
    details: { ...metrics, minInversions },
  };
}

/**
 * Flag every transaction the proposer sent to itself and placed ahead of
 * strictly higher-fee transactions — self-dealing placement that bypasses
 * the fee market. One event per self-inserted tx.
 */
export function detectSelfInsertion(block: ObservedBlock): CensorshipEvent[] {
  if (!block.proposer) return [];
  const events: CensorshipEvent[] = [];

  block.txs.forEach((tx, position) => {
    if (!tx.from || tx.from !== block.proposer) return;
    const gas = gasOf(tx);
    const outrankedBy = block.txs
      .slice(position + 1)
      .filter((other) => gasOf(other) > gas).length;
    if (outrankedBy === 0) return;

    events.push({
      masternode: block.proposer!,
      xdcAddress: toXdcAddress(block.proposer!),
      blockNumber: block.blockNumber,
      eventType: 'self_insertion',
      txHash: tx.hash,
      severity: 'warning',
      details: {
        position,
        outrankedBy,
        gasPriceWei: tx.gasPriceWei ?? '0',
      },
    });
  });

  return events;
}

/**
 * Track pending transactions against the fetched block window and flag
 * proposers that skipped the same pending tx across `skipThreshold`
 * consecutive eligible blocks while including strictly lower-fee txs.
 *
 * A block is an *eligible skip* for a candidate when it does not include
 * the candidate but does include at least one strictly lower-fee tx —
 * proof the proposer passed the candidate over, not that the block was
 * empty or the candidate underpriced. Runs scan from the chain tip
 * backwards and break at the first block that includes the candidate or is
 * ineligible (the evidence chain ends there). One event per
 * (proposer, candidate) at the most recent skipped height.
 */
export function detectCensorship(
  blocks: ObservedBlock[],
  pending: PendingCandidate[],
  skipThreshold: number = CENSORSHIP_SKIP_THRESHOLD,
): CensorshipEvent[] {
  if (blocks.length === 0 || pending.length === 0 || skipThreshold < 1) return [];

  const included = new Set<string>();
  for (const block of blocks) {
    for (const tx of block.txs) included.add(tx.hash);
  }
  // Newest first so trailing consecutive runs are measured from the tip.
  const chain = [...blocks].sort((a, b) => b.blockNumber - a.blockNumber);

  const events: CensorshipEvent[] = [];
  for (const candidate of pending) {
    if (!normalizeTxHash(candidate.hash) || candidate.gasPriceWei == null) continue;
    if (included.has(candidate.hash)) continue; // mined within the window

    const candidateGas = gasOf(candidate);
    const runs = new Map<string, { count: number; latestBlock: number }>();

    for (const block of chain) {
      const eligibleSkip =
        block.proposer !== null && block.txs.some((tx) => gasOf(tx) < candidateGas);
      if (!eligibleSkip) break; // evidence chain broken for this candidate

      const run = runs.get(block.proposer!) ?? { count: 0, latestBlock: block.blockNumber };
      run.count++;
      runs.set(block.proposer!, run);
    }

    for (const [proposer, run] of runs) {
      if (run.count < skipThreshold) continue;
      events.push({
        masternode: proposer,
        xdcAddress: toXdcAddress(proposer),
        blockNumber: run.latestBlock,
        eventType: 'censorship',
        txHash: candidate.hash,
        severity: 'critical',
        details: {
          skippedBlocks: run.count,
          skipThreshold,
          gasPriceWei: candidate.gasPriceWei,
          candidateFrom: candidate.from,
        },
      });
    }
  }

  // Deterministic ordering: lowest height first, then type, then tx hash.
  return events.sort(
    (a, b) =>
      a.blockNumber - b.blockNumber ||
      a.eventType.localeCompare(b.eventType) ||
      (a.txHash ?? '').localeCompare(b.txHash ?? ''),
  );
}

/**
 * Parse an eth_getBlockByNumber(fullTx=true) result into an ObservedBlock.
 * Returns null for pending blocks, malformed payloads, or hash-less results.
 */
export function parseObservedBlock(raw: unknown): ObservedBlock | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const blockNumber = parseQuantity(b.number);
  if (blockNumber === null) return null;
  const hash = normalizeTxHash(b.hash);
  if (!hash) return null; // pending block

  const txs: BlockTx[] = [];
  if (Array.isArray(b.transactions)) {
    for (const rawTx of b.transactions) {
      if (!rawTx || typeof rawTx !== 'object') continue;
      const t = rawTx as Record<string, unknown>;
      const txHash = normalizeTxHash(t.hash);
      if (!txHash) continue;
      txs.push({
        hash: txHash,
        from: normalizeFromAddr(t.from),
        gasPriceWei: parseWei(t.gasPrice),
      });
    }
  }

  return { blockNumber, proposer: normalizeFromAddr(b.miner), txs };
}

// ──────────────────────────────────────────────────────────────
// IO: fetch blocks + txpool, persist events, alert on new ones
// ──────────────────────────────────────────────────────────────

interface CensorshipRow {
  id: string;
  masternode: string;
  block_number: string;
  event_type: CensorshipEventType;
  tx_hash: string;
  severity: 'critical' | 'warning';
  details: Record<string, unknown> | string;
  detected_at: string;
}

interface RPCResponse {
  result?: unknown;
  error?: { code: number; message: string };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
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
      logger.warn('[Censorship] RPC error', { method, message: data.error.message });
      return null;
    }
    return data.result ?? null;
  } catch (error) {
    logger.warn('[Censorship] RPC failed', {
      method,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Persist censorship events; idempotent via the
 * (masternode, block_number, event_type, tx_hash) unique key. Block-level
 * events (txHash null) persist as ''. Returns only newly inserted events.
 */
export async function recordCensorshipEvents(
  events: CensorshipEvent[],
): Promise<CensorshipEvent[]> {
  const inserted: CensorshipEvent[] = [];
  for (const event of events) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.censorship_events
         (masternode, block_number, event_type, tx_hash, severity, details)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT ON CONSTRAINT censorship_events_unique DO NOTHING
       RETURNING id`,
      [
        event.masternode,
        event.blockNumber,
        event.eventType,
        event.txHash ?? '',
        event.severity,
        JSON.stringify(event.details ?? {}),
      ],
    );
    if (rows.length > 0) inserted.push(event);
  }
  return inserted;
}

function describeEvent(event: CensorshipEvent): { title: string; description: string } {
  const mn = `${event.xdcAddress} (${event.masternode})`;
  switch (event.eventType) {
    case 'censorship':
      return {
        title: `Censorship: ${event.xdcAddress} skipped pending tx across ${event.details.skippedBlocks} blocks`,
        description:
          `Masternode ${mn} skipped pending transaction ${event.txHash} across ` +
          `${event.details.skippedBlocks} consecutive blocks while including lower-fee ` +
          `transactions (threshold ${event.details.skipThreshold}). ` +
          `Candidate gas price: ${event.details.gasPriceWei} wei.`,
      };
    case 'self_insertion':
      return {
        title: `Self-insertion: ${event.xdcAddress} prioritised its own tx in block #${event.blockNumber}`,
        description:
          `Masternode ${mn} included its own transaction ${event.txHash} at position ` +
          `${event.details.position} of block #${event.blockNumber}, ahead of ` +
          `${event.details.outrankedBy} strictly higher-fee transactions.`,
      };
    default:
      return {
        title: `Ordering deviation: block #${event.blockNumber} by ${event.xdcAddress}`,
        description:
          `Block #${event.blockNumber} proposed by ${mn} deviates from fee-descending ` +
          `order: ${event.details.inversions} inversions across ${event.details.totalTxs} ` +
          `transactions (fairness score ${Number(event.details.fairnessScore).toFixed(3)}, ` +
          `max displacement ${event.details.maxDisplacement}).`,
      };
  }
}

/** Emit an alert for one newly recorded event via the single delivery stage (#498). */
async function sendCensorshipAlert(event: CensorshipEvent): Promise<void> {
  const { title, description } = describeEvent(event);
  try {
    const { deliverAlert } = await import('./alert-delivery');
    await deliverAlert({
      id: event.blockNumber,
      node_id: '',
      type: `masternode_${event.eventType}`,
      severity: event.severity,
      title,
      description,
      detected_at: new Date().toISOString(),
      status: 'active',
    });
  } catch (error) {
    logger.error('[Censorship] Failed to deliver alert', {
      message: (error as Error)?.message,
    });
  }
}

export interface CensorshipScanResult {
  ok: boolean;
  network: XdcNetwork;
  scannedBlocks: number;
  pendingCandidates: number;
  detected: CensorshipEvent[];
  /** Subset of `detected` that was newly persisted (and alerted). */
  newEvents: CensorshipEvent[];
  /** false when persistence was unavailable (e.g. migration 170 not applied). */
  persisted: boolean;
  error?: string;
}

/**
 * Fetch the trailing `blockWindow` blocks plus the live txpool for a network,
 * run all three detectors, persist new evidence and alert on it. Safe to
 * call from cron or a route; never throws on RPC/DB trouble.
 */
export async function scanCensorship(
  network: XdcNetwork = 'mainnet',
  options: { blockWindow?: number; skipThreshold?: number; minInversions?: number } = {},
): Promise<CensorshipScanResult> {
  const blockWindow = Math.max(options.blockWindow ?? CENSORSHIP_SCAN_BLOCKS, 1);
  const base: CensorshipScanResult = {
    ok: false,
    network,
    scannedBlocks: 0,
    pendingCandidates: 0,
    detected: [],
    newEvents: [],
    persisted: true,
  };

  const rpcUrl = getRpcUrl(network);
  const latestRaw = await rpcCall(rpcUrl, 'eth_blockNumber');
  const latest = parseQuantity(latestRaw);
  if (latest === null || latest <= 0) {
    return { ...base, error: 'eth_blockNumber unavailable' };
  }

  const from = Math.max(latest - blockWindow + 1, 0);
  const rawBlocks = await Promise.all(
    Array.from({ length: latest - from + 1 }, (_, i) =>
      rpcCall(rpcUrl, 'eth_getBlockByNumber', [`0x${(from + i).toString(16)}`, true]),
    ),
  );
  const blocks = rawBlocks
    .map(parseObservedBlock)
    .filter((b): b is ObservedBlock => b !== null);
  if (blocks.length === 0) {
    return { ...base, error: 'no blocks fetched' };
  }

  const poolRaw = await rpcCall(rpcUrl, 'txpool_content');
  const pending: PendingCandidate[] = parseTxpoolContent(poolRaw ?? {}).map((tx) => ({
    hash: tx.hash,
    from: tx.from,
    gasPriceWei: tx.gasPriceWei,
  }));

  const detected: CensorshipEvent[] = [];
  for (const block of blocks) {
    const deviation = detectOrderingDeviation(block, options.minInversions);
    if (deviation) detected.push(deviation);
    detected.push(...detectSelfInsertion(block));
  }
  detected.push(...detectCensorship(blocks, pending, options.skipThreshold));
  detected.sort(
    (a, b) =>
      a.blockNumber - b.blockNumber ||
      a.eventType.localeCompare(b.eventType) ||
      (a.txHash ?? '').localeCompare(b.txHash ?? ''),
  );

  if (detected.length === 0) {
    return { ...base, ok: true, scannedBlocks: blocks.length, pendingCandidates: pending.length };
  }

  try {
    const newEvents = await recordCensorshipEvents(detected);
    for (const event of newEvents) {
      logger.warn('[Censorship] Evidence recorded', {
        eventType: event.eventType,
        masternode: event.masternode,
        blockNumber: event.blockNumber,
        txHash: event.txHash,
      });
      await sendCensorshipAlert(event);
    }
    return {
      ...base,
      ok: true,
      scannedBlocks: blocks.length,
      pendingCandidates: pending.length,
      detected,
      newEvents,
    };
  } catch (error) {
    logger.warn('[Censorship] Persistence unavailable, serving scan-only data', {
      message: (error as Error)?.message,
    });
    return {
      ...base,
      ok: true,
      scannedBlocks: blocks.length,
      pendingCandidates: pending.length,
      detected,
      newEvents: [],
      persisted: false,
    };
  }
}

/**
 * List recorded censorship events, newest first. Returns null when the
 * censorship_events table has not been migrated yet, so callers can answer
 * with a graceful "persistence unavailable" payload instead of a 500.
 */
export async function listCensorshipEvents(
  filters: CensorshipFilters = {},
): Promise<{ events: CensorshipEvent[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.address) {
    params.push(normalizeAddress(filters.address));
    where.push(`masternode = $${params.length}`);
  }
  if (filters.eventType) {
    params.push(filters.eventType);
    where.push(`event_type = $${params.length}`);
  }
  if (filters.sinceBlock != null) {
    params.push(filters.sinceBlock);
    where.push(`block_number >= $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const rows = await queryAll<CensorshipRow & { total_count: string }>(
      `SELECT id, masternode, block_number, event_type, tx_hash, severity, details,
              detected_at, COUNT(*) OVER () AS total_count
       FROM skynet.censorship_events
       ${whereClause}
       ORDER BY block_number DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      events: rows.map((r) => ({
        masternode: r.masternode,
        xdcAddress: toXdcAddress(r.masternode),
        blockNumber: Number(r.block_number),
        eventType: r.event_type,
        txHash: r.tx_hash === '' ? null : r.tx_hash,
        severity: r.severity,
        details: typeof r.details === 'string' ? JSON.parse(r.details) : (r.details ?? {}),
        detectedAt: r.detected_at,
      })),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface CensorshipSummary {
  eventsLast24h: number;
  censorshipLast24h: number;
  distinctMasternodesLast24h: number;
  totalEvents: number;
}

/** Event counters; null when the table is not migrated yet. */
export async function summarizeCensorship(): Promise<CensorshipSummary | null> {
  try {
    const rows = await queryAll<{
      events_last_24h: string;
      censorship_last_24h: string;
      distinct_masternodes_last_24h: string;
      total_events: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS events_last_24h,
        COUNT(*) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours' AND event_type = 'censorship') AS censorship_last_24h,
        COUNT(DISTINCT masternode) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS distinct_masternodes_last_24h,
        COUNT(*) AS total_events
      FROM skynet.censorship_events
    `);
    const row = rows[0];
    return {
      eventsLast24h: Number(row?.events_last_24h ?? 0),
      censorshipLast24h: Number(row?.censorship_last_24h ?? 0),
      distinctMasternodesLast24h: Number(row?.distinct_masternodes_last_24h ?? 0),
      totalEvents: Number(row?.total_events ?? 0),
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}
