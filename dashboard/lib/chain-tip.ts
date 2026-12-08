import { queryAll } from '@/lib/db';

interface ChainTipRow {
  last_block_number: string | number | null;
  last_block_ts: string | null;
  historical_period_ms: string | number | null;
}

/** 31 rows -> 30 usable intervals, same-shaped anti-outlier filter as
 *  v_stats_network's own block_times CTE (schema.sql) but with NO
 *  freshness window — see this route's own doc comment below for why that
 *  matters. */
const RECENT_BLOCK_LIMIT = 31;

export interface ChainTip {
  chainId: number;
  lastBlockNumber: number | null;
  lastBlockTs: string | null;
  historicalPeriodMs: number | null;
}

/**
 * Observed tip + own block period for one chain. Moved verbatim out of
 * app/api/v1/stats/chain-tip/route.ts (its doc comment explains the
 * unguarded query) so /api/v1/chain/pq-progress can reuse it.
 */
export async function getChainTip(chainId: number): Promise<ChainTip> {
  const rows = await queryAll<ChainTipRow>(
    `
    WITH recent AS (
      SELECT number, hash, block_ts
      FROM skynet.stats_blocks
      WHERE chain_id = $1
        AND number > 0
        AND block_ts > '2001-01-01'::timestamptz
      ORDER BY number DESC, hash
      LIMIT ${RECENT_BLOCK_LIMIT}
    ),
    intervals AS (
      SELECT block_ts,
             LAG(block_ts) OVER (ORDER BY number, hash) AS prev_ts
      FROM recent
    )
    SELECT
      MAX(number) AS last_block_number,
      MAX(block_ts) AS last_block_ts,
      (
        SELECT AVG(EXTRACT(EPOCH FROM (i.block_ts - i.prev_ts)) * 1000)
        FROM intervals i
        WHERE i.prev_ts IS NOT NULL
          AND i.block_ts > i.prev_ts
          AND i.block_ts - i.prev_ts <= INTERVAL '120 seconds'
      ) AS historical_period_ms
    FROM recent
    `,
    [chainId]
  );

  let row = rows[0];
  // Memory-only chains (lib/chains.ts persistBlocks=false) stop writing
  // stats_blocks, so the query above is empty (chain never persisted) or
  // frozen at the last persisted block until 7-day retention purges it. The
  // per-chain tip heartbeat (migration 299) is authoritative for them — use
  // it whenever it is ahead of (or replaces) the stats_blocks tip.
  const tip = await queryAll<ChainTipRow>(
    `SELECT number AS last_block_number, block_ts AS last_block_ts,
            block_period_ms AS historical_period_ms
     FROM skynet.chain_tip WHERE chain_id = $1`,
    [chainId]
  );
  const tipNumber = tip[0]?.last_block_number != null ? Number(tip[0].last_block_number) : null;
  const sbNumber = row?.last_block_number != null ? Number(row.last_block_number) : null;
  if (tipNumber != null && (sbNumber == null || tipNumber > sbNumber)) {
    row = tip[0];
  }

  const lastBlockNumber =
    row?.last_block_number != null ? Number(row.last_block_number) : null;
  const historicalPeriodMs =
    row?.historical_period_ms != null ? Number(row.historical_period_ms) : null;
  return {
    chainId,
    lastBlockNumber: Number.isFinite(lastBlockNumber as number) ? lastBlockNumber : null,
    lastBlockTs: row?.last_block_ts ?? null,
    historicalPeriodMs:
      historicalPeriodMs != null && Number.isFinite(historicalPeriodMs) ? historicalPeriodMs : null,
  };
}
