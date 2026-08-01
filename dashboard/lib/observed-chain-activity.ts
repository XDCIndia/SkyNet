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
import { deriveObservedBlockPeriod } from './observed-sealing';

/** Same window #935 settled on (5,000 blocks, ~6ms worst-case measured) — see this module's header. */
export const OBSERVED_ACTIVITY_WINDOW_BLOCKS = 5_000;
/** Same TTL #935's observed-producer cache used — a DB read of historical blocks, not a live chain-head fetch. */
export const OBSERVED_ACTIVITY_CACHE_TTL_MS = 60_000;

export interface ObservedChainActivity {
  producers: Measured<ObservedProducerSet>;
  rotation: Measured<ObservedRotationInfo>;
  /** #946 — this chain's own measured block period (seconds), derived from
   *  the SAME rows this query already fetched (no third scan) — see
   *  `lib/observed-sealing.ts`'s `deriveObservedBlockPeriod`. `unmeasured`
   *  when fewer than 2 usable intervals exist in the window. Chains WITH a
   *  configured RPC (50/51) get a MORE authoritative period from #944's
   *  `XDPoS_networkInformation` instead — route callers prefer that source
   *  when it is available and only fall back to this one otherwise. */
  blockPeriodSeconds: Measured<number>;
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
      blockPeriodSeconds: unmeasured<number>(reason),
    };
  }

  const windowStart = Math.max(0, tip - OBSERVED_ACTIVITY_WINDOW_BLOCKS);
  const windowStartBlock = windowStart + 1;
  const windowEndBlock = tip;

  // ONE ordered SELECT — both the aggregate counts and the sequence are
  // derived from these same rows in JS below, rather than issuing a second
  // GROUP BY query for the counts. #946 adds `block_ts` to this SAME query
  // (one extra column, not an extra scan) so the per-producer "last block
  // number AND when" (needed to derive observed sealing) comes from these
  // same rows too — see the per-producer `lastBlockNumber`/`lastBlockTs`
  // tracking below.
  const rows = await queryAll<{ number: string | number; miner: string | null; block_ts: string | null }>(
    `SELECT number, miner, block_ts
     FROM skynet.stats_blocks
     WHERE chain_id = $1
       AND number > $2
     ORDER BY number DESC`,
    [chainId, windowStart]
  );
  const samples = rows.map((r) => ({ number: Number(r.number), miner: r.miner }));
  // #946 — same rows, normalized numeric `number` (the DB driver may return
  // BIGINT columns as strings) for the period measurement below.
  const periodSamples = rows.map((r) => ({ number: Number(r.number), block_ts: r.block_ts }));

  // Rows arrive newest-first (`ORDER BY number DESC`), so the FIRST row seen
  // for a given miner during this single pass is automatically that miner's
  // highest (most recent) block number in the window — captured once, never
  // overwritten by an older row encountered later in the same loop.
  const producerCounts = new Map<string, number>();
  const producerLastBlock = new Map<string, { lastBlockNumber: number; lastBlockTs: string | null }>();
  for (const r of rows) {
    if (!r.miner || isZeroAddress(r.miner)) continue;
    const lower = r.miner.toLowerCase();
    const number = Number(r.number);
    producerCounts.set(lower, (producerCounts.get(lower) ?? 0) + 1);
    if (!producerLastBlock.has(lower)) {
      producerLastBlock.set(lower, { lastBlockNumber: number, lastBlockTs: r.block_ts });
    }
  }

  const producers = deriveObservedProducerSet({
    chainId,
    producerCounts: Array.from(producerCounts.entries()).map(([miner, blocks]) => {
      const last = producerLastBlock.get(miner);
      return {
        miner,
        blocks,
        ...(last?.lastBlockNumber != null ? { lastBlockNumber: last.lastBlockNumber } : {}),
        ...(last?.lastBlockTs != null ? { lastBlockTs: last.lastBlockTs } : {}),
      };
    }),
    windowStartBlock,
    windowEndBlock,
  });
  const rotation = deriveObservedRotation({ chainId, samples, windowStartBlock, windowEndBlock });
  // #946 — same `rows` (already the most-recent-first 5,000-block window),
  // no additional query: take the newest slice and measure this chain's own
  // inter-block interval, mirroring app/api/v1/stats/chain-tip/route.ts's
  // SQL-side computation but done here in JS against rows already in hand.
  const blockPeriodSeconds = deriveObservedBlockPeriod(chainId, periodSamples);

  return { producers, rotation, blockPeriodSeconds };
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
