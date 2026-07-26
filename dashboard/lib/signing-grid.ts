/**
 * Signing Grid (Issue #672)
 *
 * Per-masternode matrix of the last N blocks (signed vs missed), built from
 * skynet.node_metrics — the same underlying missed-block data that feeds the
 * gap-blocks view (block_producer / expected_block_producer /
 * gap_block_detected, migration 004).
 *
 * Cell semantics:
 *   - 'sealed'  — the masternode produced the block (signed its slot).
 *   - 'missed'  — the masternode was the expected producer but did not seal
 *                 the block (gap detected / different producer recorded).
 *   - 'idle'    — the block was not assigned to this masternode.
 */

import { queryAll } from '@/lib/db';
import { memGet, memSet } from '@/lib/cache';
import { logger } from '@/lib/logger';
import { normalizeAddress, toXdcAddress } from '@/lib/sealing-accountability';

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

export type SigningCellStatus = 'sealed' | 'missed' | 'idle';

export interface SigningBlock {
  blockNumber: number;
  /** Actual sealer, normalized lowercase 0x form (null when unrecorded). */
  producer: string | null;
  /** Expected sealer per XDPoS rotation, normalized lowercase 0x form. */
  expectedProducer: string | null;
  gapDetected: boolean;
  observedAt: string | null;
}

export interface SigningGridBlock {
  blockNumber: number;
  producer: string | null;
  expectedProducer: string | null;
  gapDetected: boolean;
}

export interface SigningGridRow {
  address: string;
  xdcAddress: string;
  /** One cell per grid block (ascending block order). */
  cells: SigningCellStatus[];
  sealedCount: number;
  missedCount: number;
  /** 0-100, null when the node had no assigned slots in the window. */
  signRate: number | null;
}

export interface SigningGrid {
  status: 'ok' | 'no_data';
  /** Blocks in the window, ascending by number. */
  blocks: SigningGridBlock[];
  masternodes: SigningGridRow[];
  summary: {
    blockCount: number;
    masternodeCount: number;
    sealedSlots: number;
    missedSlots: number;
  };
  computedAt: string;
}

// ──────────────────────────────────────────────────────────────
// Pure computation (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

/** Classify one block for one masternode. */
export function classifyCell(block: SigningBlock, address: string): SigningCellStatus {
  if (block.producer && block.producer === address) return 'sealed';
  if (
    block.expectedProducer === address &&
    (block.gapDetected || block.producer !== block.expectedProducer)
  ) {
    return 'missed';
  }
  return 'idle';
}

/**
 * Build the masternode x block matrix from observed blocks. Blocks are
 * deduplicated by number (a gap flag on any observation wins) and sorted
 * ascending; masternodes are the union of expected and actual producers,
 * sorted by missed count desc then address.
 */
export function buildSigningGrid(blocks: SigningBlock[]): SigningGrid {
  // Deduplicate by block number, merging observations.
  const byNumber = new Map<number, SigningBlock>();
  for (const raw of blocks) {
    if (!Number.isFinite(raw.blockNumber)) continue;
    const existing = byNumber.get(raw.blockNumber);
    if (!existing) {
      byNumber.set(raw.blockNumber, { ...raw });
      continue;
    }
    existing.gapDetected = existing.gapDetected || raw.gapDetected;
    if (!existing.producer && raw.producer) existing.producer = raw.producer;
    if (!existing.expectedProducer && raw.expectedProducer) {
      existing.expectedProducer = raw.expectedProducer;
    }
    if (!existing.observedAt && raw.observedAt) existing.observedAt = raw.observedAt;
  }

  const sorted = [...byNumber.values()].sort((a, b) => a.blockNumber - b.blockNumber);

  // Masternode set: union of expected + actual producers.
  const addresses = new Set<string>();
  for (const block of sorted) {
    if (block.expectedProducer) addresses.add(block.expectedProducer);
    if (block.producer) addresses.add(block.producer);
  }

  const gridBlocks: SigningGridBlock[] = sorted.map((b) => ({
    blockNumber: b.blockNumber,
    producer: b.producer,
    expectedProducer: b.expectedProducer,
    gapDetected: b.gapDetected,
  }));

  const masternodes: SigningGridRow[] = [...addresses].map((address) => {
    const cells = sorted.map((block) => classifyCell(block, address));
    const sealedCount = cells.filter((c) => c === 'sealed').length;
    const missedCount = cells.filter((c) => c === 'missed').length;
    const assigned = sealedCount + missedCount;
    return {
      address,
      xdcAddress: toXdcAddress(address),
      cells,
      sealedCount,
      missedCount,
      signRate: assigned > 0 ? Math.round((sealedCount / assigned) * 10000) / 100 : null,
    };
  });

  masternodes.sort(
    (a, b) => b.missedCount - a.missedCount || a.address.localeCompare(b.address),
  );

  return {
    status: sorted.length > 0 ? 'ok' : 'no_data',
    blocks: gridBlocks,
    masternodes,
    summary: {
      blockCount: sorted.length,
      masternodeCount: masternodes.length,
      sealedSlots: masternodes.reduce((sum, m) => sum + m.sealedCount, 0),
      missedSlots: masternodes.reduce((sum, m) => sum + m.missedCount, 0),
    },
    computedAt: new Date().toISOString(),
  };
}

// ──────────────────────────────────────────────────────────────
// IO: observed blocks from skynet.node_metrics
// ──────────────────────────────────────────────────────────────

/**
 * Load the most recent `count` blocks with producer info from
 * skynet.node_metrics. Multiple nodes report the same block, so rows are
 * grouped by block height; a gap flag on any report wins.
 */
export async function fetchSigningBlocks(count: number): Promise<SigningBlock[]> {
  const rows = await queryAll(
    `SELECT block_height,
            MAX(block_producer)          AS block_producer,
            MAX(expected_block_producer) AS expected_block_producer,
            BOOL_OR(COALESCE(gap_block_detected, FALSE)) AS gap_detected,
            MAX(collected_at)            AS observed_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
       AND (block_producer IS NOT NULL OR expected_block_producer IS NOT NULL)
     GROUP BY block_height
     ORDER BY block_height DESC
     LIMIT $1`,
    [count],
  );

  return rows
    .map((r: any) => ({
      blockNumber: parseInt(r.block_height, 10),
      producer: normalizeAddress(r.block_producer),
      expectedProducer: normalizeAddress(r.expected_block_producer),
      gapDetected: r.gap_detected === true,
      observedAt: r.observed_at ? new Date(r.observed_at).toISOString() : null,
    }))
    .filter((b: SigningBlock) => Number.isFinite(b.blockNumber));
}

const MEM_CACHE_TTL_SECONDS = 30; // block-time granularity — short memoization

/**
 * Get the signing grid for the last `count` blocks. Optionally filtered to a
 * single masternode (normalized lowercase 0x address). Degrades gracefully:
 * DB failure or an empty window yields status 'no_data'.
 */
export async function getSigningGrid(count: number, masternode?: string | null): Promise<SigningGrid> {
  const memKey = `skynet:signing-grid:${count}`;
  let grid = memGet<SigningGrid>(memKey);

  if (!grid) {
    try {
      const blocks = await fetchSigningBlocks(count);
      grid = buildSigningGrid(blocks);
    } catch (error: any) {
      logger.warn('[SigningGrid] failed to load blocks', { message: error?.message });
      grid = buildSigningGrid([]);
    }
    memSet(memKey, grid, MEM_CACHE_TTL_SECONDS);
  }

  if (masternode) {
    return {
      ...grid,
      masternodes: grid.masternodes.filter((m) => m.address === masternode),
    };
  }
  return grid;
}
