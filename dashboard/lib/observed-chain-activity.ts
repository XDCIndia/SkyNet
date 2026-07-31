/**
 * Shared observed-block-activity query (#942 parts 1 + 2).
 *
 * ONE bounded query per chain against `skynet.stats_blocks` backs BOTH:
 *   - the observed PRODUCER SET (#935's `deriveObservedProducerSet` — tier 2
 *     of the quorum basis priority, and #942 part 1's "has this coinbase
 *     actually produced a block" check), and
 *   - the observed ROTATION order + deviations (#942 part 2, non-RPC chains
 *     only in the UI, but computed uniformly here).
 *
 * #942 part 1 is explicit: "reuse #935's deriveObservedProducerSet ... do not
 * write a second producer query." Before this change,
 * `app/api/v1/stats/xdpos-panel/route.ts` had its own inline GROUP BY query
 * for the producer-count tier. This module replaces that inline query (see
 * the route's own history) with the single ordered SELECT below, deriving
 * BOTH the aggregate counts AND the sequence from the SAME rows — one query,
 * not two, and the same window/index/cache discipline #935 already
 * established (5,000-block window via `idx_stats_blocks_chain_number`
 * (chain_id, number DESC); EXPLAIN ANALYZE against production 2026-08-01
 * measured ~6ms for chain 34093 (232k rows, the largest chain) and ~5.8ms
 * for chain 747 at this window size).
 *
 * Called for EVERY chain — including 50/51, which have a configured RPC —
 * because #942 part 1's coinbase-vs-producer check applies fleet-wide, not
 * only to the chains without an RPC. Only the ROTATION half is
 * RPC-conditionally hidden, and that gating lives at the UI/route-caller
 * layer (existing `!hasConfiguredRpc(chainId)` checks), not here: this
 * module has no opinion about which chains have an RPC.
 */
import { queryAll, queryOne } from './db';
import { withCacheMem } from './cache';
import { unmeasured, type Measured } from './measured-contract';
import {
  deriveObservedProducerSet,
  deriveObservedRotation,
  isZeroAddress,
  type ObservedProducerSet,
  type ObservedRotationInfo,
} from './xdpos-panel';

/** Same window #935 settled on (5,000 blocks, ~6ms worst-case measured) — see this module's header. */
export const OBSERVED_ACTIVITY_WINDOW_BLOCKS = 5_000;
/** Same TTL #935's observed-producer cache used — a DB read of historical blocks, not a live chain-head fetch. */
export const OBSERVED_ACTIVITY_CACHE_TTL_MS = 60_000;

export interface ObservedChainActivity {
  producers: Measured<ObservedProducerSet>;
  rotation: Measured<ObservedRotationInfo>;
}

async function fetchObservedChainActivityUncached(chainId: number): Promise<ObservedChainActivity> {
  const tipRow = await queryOne<{ max: string | number | null }>(
    `SELECT max(number) AS max FROM skynet.stats_blocks WHERE chain_id = $1`,
    [chainId]
  );
  const tip = tipRow?.max != null ? Number(tipRow.max) : null;
  if (tip == null || !Number.isFinite(tip)) {
    const reason = `No blocks have ever been recorded for chain ${chainId} in skynet.stats_blocks — nothing to derive an observed producer set or rotation from.`;
    return {
      producers: unmeasured<ObservedProducerSet>(reason),
      rotation: unmeasured<ObservedRotationInfo>(reason),
    };
  }

  const windowStart = Math.max(0, tip - OBSERVED_ACTIVITY_WINDOW_BLOCKS);
  const windowStartBlock = windowStart + 1;
  const windowEndBlock = tip;

  // ONE ordered SELECT — both the aggregate counts and the sequence are
  // derived from these same rows in JS below, rather than issuing a second
  // GROUP BY query for the counts.
  const rows = await queryAll<{ number: string | number; miner: string | null }>(
    `SELECT number, miner
     FROM skynet.stats_blocks
     WHERE chain_id = $1
       AND number > $2
     ORDER BY number DESC`,
    [chainId, windowStart]
  );
  const samples = rows.map((r) => ({ number: Number(r.number), miner: r.miner }));

  const producerCounts = new Map<string, number>();
  for (const s of samples) {
    if (!s.miner || isZeroAddress(s.miner)) continue;
    const lower = s.miner.toLowerCase();
    producerCounts.set(lower, (producerCounts.get(lower) ?? 0) + 1);
  }

  const producers = deriveObservedProducerSet({
    chainId,
    producerCounts: Array.from(producerCounts.entries()).map(([miner, blocks]) => ({ miner, blocks })),
    windowStartBlock,
    windowEndBlock,
  });
  const rotation = deriveObservedRotation({ chainId, samples, windowStartBlock, windowEndBlock });

  return { producers, rotation };
}

/**
 * Cached wrapper (withCacheMem — #935's own discipline): one DB round-trip
 * per chain per OBSERVED_ACTIVITY_CACHE_TTL_MS window, process-wide, never
 * per request.
 */
export function getObservedChainActivity(chainId: number): Promise<ObservedChainActivity> {
  return withCacheMem(`xdpos-observed-activity:${chainId}`, OBSERVED_ACTIVITY_CACHE_TTL_MS, () =>
    fetchObservedChainActivityUncached(chainId)
  );
}
