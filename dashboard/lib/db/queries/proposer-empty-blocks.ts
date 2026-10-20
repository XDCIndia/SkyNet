/**
 * Per-proposer empty-block counts from skynet.stats_blocks (#1176).
 * An empty block is one with tx_count = 0, attributed to its miner (the
 * sealer). Takes an executor `exec(sql, params?)` like sealing-stats.ts.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

export interface ProposerBlockCounts {
  miner: string; // lowercase 0x
  total: number;
  empty: number;
}

export interface EmptyBlockStat {
  empty: number;
  total: number;
  /** empty / total, 0 when the proposer sealed no blocks (never NaN). */
  ratio: number;
}

export function toEmptyBlockStat(empty: number, total: number): EmptyBlockStat {
  return { empty, total, ratio: total > 0 ? empty / total : 0 };
}

/**
 * Empty and total block counts per miner over the trailing `windowHours`
 * (block_ts >= NOW() - window, inclusive lower bound). `miner` filters to one
 * address, matched case-insensitively.
 */
export async function proposerBlockCounts(
  exec: Exec<{ rows: Array<{ miner: string; total: string | number; empty: string | number }> }>,
  chainId: number,
  windowHours: number,
  miner?: string
): Promise<ProposerBlockCounts[]> {
  const params: any[] = [chainId, windowHours];
  let filter = '';
  if (miner) {
    params.push(miner.toLowerCase().replace(/^xdc/, '0x'));
    filter = 'AND LOWER(miner) = $3';
  }
  const res = await exec(
    `SELECT LOWER(miner) AS miner,
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE tx_count = 0) AS empty
       FROM skynet.stats_blocks
      WHERE chain_id = $1
        AND miner IS NOT NULL
        AND block_ts >= NOW() - make_interval(hours => $2::int)
        ${filter}
      GROUP BY LOWER(miner)`,
    params
  );
  return res.rows.map((r) => ({ miner: r.miner, total: Number(r.total), empty: Number(r.empty) }));
}
