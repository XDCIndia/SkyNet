/**
 * Sealing-Slot Accountability (Issue #473)
 *
 * Per-epoch XDPoS 2.0 sealing accountability: which masternodes sealed their
 * assigned slots in epoch N. Slot assignment follows the XDPoS 2.0 round-robin
 * rotation over the epoch masternode set (slot s -> masternodes[s % N]).
 *
 * Data sources:
 *   - Masternode set: RPC XDPoS_getMasternodesByNumber at the epoch start block
 *     (degrades gracefully — RPC failures yield status 'unavailable').
 *   - Sealed blocks: skynet.stats_blocks (blocks observed by the stats feed).
 *
 * Computed results are persisted to skynet.sealing_stats (migration 106),
 * which doubles as the persistent cache for the API route.
 */

import { query, queryAll } from '@/lib/db';
import { getRpcUrl } from '@/lib/rpc';
import { memGet, memSet } from '@/lib/cache';
import { logger } from '@/lib/logger';

export const EPOCH_LENGTH = 900;

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

export interface ObservedBlock {
  blockNumber: number;
  /** Miner/sealer address (0x- or xdc-prefixed, any case). */
  miner: string;
}

export interface MasternodeSealing {
  address: string; // normalized lowercase 0x form
  xdcAddress: string;
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
  /** 0-100, null when the masternode had no assigned slots. */
  sealRate: number | null;
}

export interface EpochSealing {
  epoch: number;
  startBlock: number;
  endBlock: number;
  status: 'ok' | 'no_data' | 'unavailable';
  /** 'cache' (sealing_stats), 'computed' (fresh), or null. */
  source: 'cache' | 'computed' | null;
  error?: string;
  masternodes: MasternodeSealing[];
  summary: {
    masternodeCount: number;
    assignedSlots: number;
    sealedSlots: number;
    missedSlots: number;
    observedBlocks: number;
    sealRate: number | null;
  };
  computedAt: string;
}

// ──────────────────────────────────────────────────────────────
// Pure computation (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

/** Normalize an XDC/EVM address to lowercase 0x form. Returns null if invalid. */
export function normalizeAddress(addr: string | null | undefined): string | null {
  if (!addr || typeof addr !== 'string') return null;
  const hex = addr.toLowerCase().replace(/^xdc/, '0x');
  return /^0x[0-9a-f]{40}$/.test(hex) ? hex : null;
}

export function toXdcAddress(addr: string): string {
  return addr.startsWith('0x') ? 'xdc' + addr.slice(2) : addr;
}

export function getEpochStartBlock(epoch: number): number {
  return epoch * EPOCH_LENGTH;
}

export function getEpochEndBlock(epoch: number): number {
  return epoch * EPOCH_LENGTH + EPOCH_LENGTH - 1;
}

/**
 * Assign each slot of an epoch to a masternode via round-robin rotation:
 * slot index s (block = epochStart + s) -> masternodes[s % N].
 * Returns slot index -> masternode address.
 */
export function assignSlots(epoch: number, masternodes: string[]): Map<number, string> {
  const assignments = new Map<number, string>();
  if (masternodes.length === 0) return assignments;
  for (let s = 0; s < EPOCH_LENGTH; s++) {
    const mn = masternodes[s % masternodes.length];
    if (mn) assignments.set(s, mn);
  }
  return assignments;
}

/**
 * Compute per-masternode sealing accountability for an epoch from the
 * masternode set and the blocks observed in the epoch range.
 */
export function computeSealingAccountability(
  epoch: number,
  masternodes: string[],
  blocks: ObservedBlock[],
): EpochSealing {
  const startBlock = getEpochStartBlock(epoch);
  const endBlock = getEpochEndBlock(epoch);

  const stats = new Map<string, MasternodeSealing>();
  for (const raw of masternodes) {
    const address = normalizeAddress(raw);
    if (!address) continue; // hostile/malformed RPC string — skip
    stats.set(address, {
      address,
      xdcAddress: toXdcAddress(address),
      assignedSlots: 0,
      sealedSlots: 0,
      missedSlots: 0,
      sealRate: null,
    });
  }

  // Assigned slots from rotation
  const rotation = masternodes.map((a) => normalizeAddress(a)).filter((a): a is string => !!a);
  const assignments = assignSlots(epoch, rotation);
  for (const address of assignments.values()) {
    const entry = stats.get(address);
    if (entry) entry.assignedSlots++;
  }

  // Sealed slots from observed blocks in range
  let observedBlocks = 0;
  for (const block of blocks) {
    if (block.blockNumber < startBlock || block.blockNumber > endBlock) continue;
    observedBlocks++;
    const miner = normalizeAddress(block.miner);
    if (!miner) continue;
    const entry = stats.get(miner);
    if (entry) entry.sealedSlots++;
    // A block sealed by an out-of-set address counts as observed but is not
    // attributed to any masternode (it still implies the assigned node missed).
  }

  let totalAssigned = 0;
  let totalSealed = 0;
  let totalMissed = 0;
  for (const entry of stats.values()) {
    entry.missedSlots = Math.max(0, entry.assignedSlots - entry.sealedSlots);
    entry.sealRate =
      entry.assignedSlots > 0
        ? Math.round((entry.sealedSlots / entry.assignedSlots) * 10000) / 100
        : null;
    totalAssigned += entry.assignedSlots;
    totalSealed += entry.sealedSlots;
    totalMissed += entry.missedSlots;
  }

  const masternodesOut = [...stats.values()].sort(
    (a, b) => b.missedSlots - a.missedSlots || a.address.localeCompare(b.address),
  );

  return {
    epoch,
    startBlock,
    endBlock,
    status: 'ok',
    source: null,
    masternodes: masternodesOut,
    summary: {
      masternodeCount: masternodesOut.length,
      assignedSlots: totalAssigned,
      sealedSlots: totalSealed,
      missedSlots: totalMissed,
      observedBlocks,
      sealRate:
        totalAssigned > 0
          ? Math.round((totalSealed / totalAssigned) * 10000) / 100
          : null,
    },
    computedAt: new Date().toISOString(),
  };
}

// ──────────────────────────────────────────────────────────────
// IO: masternode set (RPC) + observed blocks (DB) + cache (DB)
// ──────────────────────────────────────────────────────────────

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) {
    throw new Error(`RPC error: ${response.status}`);
  }
  const data = await response.json();
  if (data.error) {
    throw new Error(`RPC error: ${data.error.message}`);
  }
  return data.result;
}

/** Fetch the masternode set in effect at the epoch start block. */
export async function fetchMasternodeSet(epoch: number, network?: string): Promise<string[]> {
  const rpcUrl = getRpcUrl(network);
  const startBlock = getEpochStartBlock(epoch);
  const result = await rpcCall(rpcUrl, 'XDPoS_getMasternodesByNumber', [
    `0x${startBlock.toString(16)}`,
  ]);
  const list: string[] = result?.Masternodes || [];
  return list
    .map((a) => normalizeAddress(a))
    .filter((a): a is string => !!a);
}

/** Load observed blocks (miner per block) in the epoch range from stats_blocks. */
export async function fetchObservedBlocks(epoch: number): Promise<ObservedBlock[]> {
  const rows = await queryAll(
    `SELECT number, miner
     FROM skynet.stats_blocks
     WHERE number BETWEEN $1 AND $2
       AND miner IS NOT NULL
     ORDER BY number`,
    [getEpochStartBlock(epoch), getEpochEndBlock(epoch)],
  );
  return rows.map((r: any) => ({
    blockNumber: parseInt(r.number, 10),
    miner: r.miner,
  }));
}

/** Read cached sealing stats for an epoch. Returns null when not cached. */
export async function readCachedEpochSealing(epoch: number): Promise<EpochSealing | null> {
  const rows = await queryAll(
    `SELECT masternode, assigned_slots, sealed_slots, missed_slots, seal_rate, computed_at
     FROM skynet.sealing_stats
     WHERE epoch = $1`,
    [epoch],
  );
  if (rows.length === 0) return null;

  const masternodes: MasternodeSealing[] = rows.map((r: any) => ({
    address: r.masternode,
    xdcAddress: toXdcAddress(r.masternode),
    assignedSlots: parseInt(r.assigned_slots, 10),
    sealedSlots: parseInt(r.sealed_slots, 10),
    missedSlots: parseInt(r.missed_slots, 10),
    sealRate: r.seal_rate === null ? null : parseFloat(r.seal_rate),
  }));

  const summary: EpochSealing['summary'] = {
    masternodeCount: masternodes.length,
    assignedSlots: masternodes.reduce((sum, m) => sum + m.assignedSlots, 0),
    sealedSlots: masternodes.reduce((sum, m) => sum + m.sealedSlots, 0),
    missedSlots: masternodes.reduce((sum, m) => sum + m.missedSlots, 0),
    observedBlocks: 0,
    sealRate: null,
  };
  summary.sealRate =
    summary.assignedSlots > 0
      ? Math.round((summary.sealedSlots / summary.assignedSlots) * 10000) / 100
      : null;

  return {
    epoch,
    startBlock: getEpochStartBlock(epoch),
    endBlock: getEpochEndBlock(epoch),
    status: 'ok',
    source: 'cache',
    masternodes,
    summary,
    computedAt: rows[0].computed_at
      ? new Date(rows[0].computed_at).toISOString()
      : new Date().toISOString(),
  };
}

/** Persist computed stats (upsert) — skynet.sealing_stats is the cache. */
export async function persistEpochSealing(result: EpochSealing): Promise<void> {
  for (const m of result.masternodes) {
    await query(
      `INSERT INTO skynet.sealing_stats
         (epoch, masternode, assigned_slots, sealed_slots, missed_slots, seal_rate, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'computed')
       ON CONFLICT (epoch, masternode) DO UPDATE SET
         assigned_slots = EXCLUDED.assigned_slots,
         sealed_slots   = EXCLUDED.sealed_slots,
         missed_slots   = EXCLUDED.missed_slots,
         seal_rate      = EXCLUDED.seal_rate,
         source         = EXCLUDED.source,
         computed_at    = NOW()`,
      [result.epoch, m.address, m.assignedSlots, m.sealedSlots, m.missedSlots, m.sealRate],
    );
  }
}

const MEM_CACHE_TTL_SECONDS = 300; // 5 min per-epoch memoization

function emptyResult(epoch: number, status: EpochSealing['status'], error?: string): EpochSealing {
  return {
    epoch,
    startBlock: getEpochStartBlock(epoch),
    endBlock: getEpochEndBlock(epoch),
    status,
    source: null,
    error,
    masternodes: [],
    summary: {
      masternodeCount: 0,
      assignedSlots: 0,
      sealedSlots: 0,
      missedSlots: 0,
      observedBlocks: 0,
      sealRate: null,
    },
    computedAt: new Date().toISOString(),
  };
}

/**
 * Get sealing accountability for an epoch: DB cache first, otherwise compute
 * from observed blocks + RPC masternode set and persist. Degrades gracefully:
 * RPC failure -> status 'unavailable'; no observed blocks -> status 'no_data'.
 */
export async function getEpochSealing(epoch: number, network?: string): Promise<EpochSealing> {
  const memKey = `skynet:sealing:${epoch}`;
  const memoized = memGet<EpochSealing>(memKey);
  if (memoized) return memoized;

  const result = await computeEpochSealing(epoch, network);
  // Only memoize definitive results; transient RPC failures should retry.
  if (result.status !== 'unavailable') {
    memSet(memKey, result, MEM_CACHE_TTL_SECONDS);
  }
  return result;
}

async function computeEpochSealing(epoch: number, network?: string): Promise<EpochSealing> {
  try {
    const cached = await readCachedEpochSealing(epoch);
    if (cached) return cached;
  } catch (error: any) {
    // Cache table may not exist yet (migration not applied) — compute anyway.
    logger.warn('[Sealing] cache read failed, computing fresh', { message: error?.message });
  }

  const blocks = await fetchObservedBlocks(epoch);
  if (blocks.length === 0) {
    return emptyResult(epoch, 'no_data', 'No observed blocks for this epoch');
  }

  let masternodes: string[];
  try {
    masternodes = await fetchMasternodeSet(epoch, network);
  } catch (error: any) {
    logger.warn('[Sealing] RPC masternode set unavailable', { message: error?.message });
    return emptyResult(epoch, 'unavailable', `RPC unavailable: ${error?.message ?? 'unknown'}`);
  }
  if (masternodes.length === 0) {
    return emptyResult(epoch, 'unavailable', 'RPC returned an empty masternode set');
  }

  const computed = computeSealingAccountability(epoch, masternodes, blocks);
  computed.source = 'computed';

  try {
    await persistEpochSealing(computed);
  } catch (error: any) {
    // Persistence failure must not break the read path.
    logger.warn('[Sealing] failed to persist stats', { message: error?.message });
  }

  return computed;
}

/**
 * Backfill the most recent completed epochs (used by the background job).
 * Skips epochs already cached.
 *
 * #813: this used to swallow every error unconditionally ("never throws"),
 * including the case where the RPC masternode-set lookup fails for every
 * epoch attempted this cycle. In production `XDPoS_getMasternodesByNumber`
 * has been failing (RPC 403) on every single invocation, so this job ran
 * every 5 minutes, attempted the same 3 epochs, got 'unavailable' for all
 * three every time, persisted nothing (persistEpochSealing is only reached
 * on success), and reported nothing — forever. Because the scheduler
 * (services/background-jobs.ts's scheduleJob) only records a job failure
 * when the callback throws, a job that "succeeds" at doing nothing never
 * tripped the existing consecutive-failure alert (lib/job-monitor.ts,
 * JOB_FAILURE_ALERT_THRESHOLD=3): every run was recorded as a clean success.
 *
 * Fix, two parts:
 *
 * 1. Cost: `fetchMasternodeSet()` hits the *same* RPC endpoint for every
 *    epoch in this loop. An 'unavailable' result from it is an HTTP/transport
 *    failure (e.g. 403), not a per-block one — retrying that same endpoint
 *    for the next (older, nearby) epoch a few milliseconds later is not
 *    going to behave differently. So the loop now stops at the first
 *    'unavailable' result instead of always burning a DB read + an RPC round
 *    trip for all `count` epochs every cycle: at 5-min cadence with 3 epochs,
 *    that was 1 (max-block query) + 3 × (cache-read + observed-blocks read)
 *    = 7 DB queries and 3 RPC calls per cycle — 2,016 DB queries/day and 864
 *    failed RPC calls/day, forever, for zero persisted rows. Stopping at the
 *    first failure cuts that to 3 DB queries and 1 RPC call per cycle while
 *    the outage lasts (~57%/~67% fewer respectively) without giving up on
 *    other epochs when the RPC is actually healthy (no early exit happens on
 *    a non-'unavailable' result, e.g. legitimate 'no_data').
 * 2. Visibility: if *every* epoch attempted this cycle came back
 *    'unavailable' (whether that's `count` epochs on a healthy RPC, or just
 *    the one the loop stopped at), throw once at the end so scheduleJob's
 *    existing reportJobRun(name, false, err) path takes over: after
 *    JOB_FAILURE_ALERT_THRESHOLD consecutive cycles it raises the same
 *    "Background job failing" critical alert every other background job in
 *    this file already gets, instead of a bespoke mechanism. "No eligible
 *    epochs found" (maxBlock === 0) is the only truly benign, non-throwing
 *    outcome (the stats-blocks feed just hasn't caught up yet).
 */
export async function backfillRecentEpochs(count: number, network?: string): Promise<void> {
  const rows = await queryAll(
    `SELECT MAX(number) AS max_number FROM skynet.stats_blocks`,
  );
  const maxBlock = parseInt(rows[0]?.max_number ?? '0', 10);
  if (!maxBlock) return;

  const currentEpoch = Math.floor(maxBlock / EPOCH_LENGTH);
  const lastCompleted = currentEpoch - 1;

  let attempted = 0;
  let unavailable = 0;
  let lastUnavailableError: string | undefined;

  for (let epoch = lastCompleted; epoch > lastCompleted - count && epoch >= 0; epoch--) {
    attempted++;
    try {
      const result = await getEpochSealing(epoch, network);
      if (result.status === 'unavailable') {
        unavailable++;
        lastUnavailableError = result.error;
        break; // same RPC endpoint would fail identically for older epochs too
      }
    } catch (error: any) {
      // getEpochSealing/computeEpochSealing degrade internally and are not
      // expected to throw, but treat an unexpected throw the same as
      // 'unavailable' (and stop the same way) rather than losing the signal.
      unavailable++;
      lastUnavailableError = error?.message ?? String(error);
      logger.warn('[Sealing] backfill failed for epoch', { epoch, message: lastUnavailableError });
      break;
    }
  }

  if (attempted > 0 && unavailable === attempted) {
    throw new Error(
      `Sealing backfill: masternode-set RPC unavailable (stopped after ${attempted} of ${count} ` +
      `epoch(s) attempted this cycle). Last error: ${lastUnavailableError ?? 'unknown'}`
    );
  }
}
