/**
 * Reads backing date-range reward statements (#1163): block timestamps (to
 * map calendar dates to epochs and epochs to days) and the daily XDC/USD
 * price table. Executor style like sealing-stats.ts; never touches
 * skynet.node_metrics.
 *
 * Block times come from skynet.chain_blocks (indexer), falling back to
 * skynet.stats_blocks (ethstats feed) when the indexer has no rows.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;
type Rows<T> = { rows: T[] };

// Fixed identifiers (never user input).
const SOURCES = [
  { table: 'skynet.chain_blocks', ts: 'timestamp' },
  { table: 'skynet.stats_blocks', ts: 'block_ts' },
] as const;

export interface BlockAnchor {
  number: number;
  ts: number; // epoch ms
}

export interface BlockAnchors {
  first: BlockAnchor;
  last: BlockAnchor;
}

const toAnchor = (r: { number: string | number; ts: string | Date }): BlockAnchor => ({
  number: Number(r.number),
  ts: new Date(r.ts).getTime(),
});

/** Earliest and latest block with a timestamp, or null when none are indexed. */
export async function blockAnchors(
  exec: Exec<Rows<{ number: string | number; ts: string | Date }>>,
  chainId: number,
): Promise<BlockAnchors | null> {
  for (const { table, ts } of SOURCES) {
    const sql = (dir: 'ASC' | 'DESC') =>
      `SELECT number, ${ts} AS ts FROM ${table}
        WHERE chain_id = $1 AND ${ts} IS NOT NULL
        ORDER BY number ${dir} LIMIT 1`;
    const [first, last] = await Promise.all([exec(sql('ASC'), [chainId]), exec(sql('DESC'), [chainId])]);
    if (first.rows[0] && last.rows[0]) {
      return { first: toAnchor(first.rows[0]), last: toAnchor(last.rows[0]) };
    }
  }
  return null;
}

/**
 * Lowest block number whose timestamp is >= `iso`, or null.
 * ponytail: PK scan with a timestamp filter; add a timestamp index on
 * chain_blocks if this is ever called in a hot path.
 */
export async function firstBlockAtOrAfter(
  exec: Exec<Rows<{ number: string | number }>>,
  chainId: number,
  iso: string,
): Promise<number | null> {
  for (const { table, ts } of SOURCES) {
    const res = await exec(
      `SELECT MIN(number) AS number FROM ${table} WHERE chain_id = $1 AND ${ts} >= $2`,
      [chainId, iso],
    );
    const n = res.rows[0]?.number;
    if (n != null) return Number(n);
  }
  return null;
}

/** Timestamps (epoch ms) of the given block numbers that are indexed. */
export async function blockTimes(
  exec: Exec<Rows<{ number: string | number; ts: string | Date }>>,
  chainId: number,
  numbers: number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (numbers.length === 0) return out;
  for (const { table, ts } of SOURCES) {
    const missing = numbers.filter((n) => !out.has(n));
    if (missing.length === 0) break;
    const res = await exec(
      `SELECT number, MIN(${ts}) AS ts FROM ${table}
        WHERE chain_id = $1 AND number = ANY($2::bigint[]) AND ${ts} IS NOT NULL
        GROUP BY number`,
      [chainId, missing],
    );
    for (const r of res.rows) out.set(Number(r.number), new Date(r.ts).getTime());
  }
  return out;
}

export interface DailyPrice {
  priceUsd: number;
  source: string;
}

/** Daily XDC/USD prices (skynet.xdc_price_daily, migration 200) keyed by YYYY-MM-DD. */
export async function dailyPrices(
  exec: Exec<Rows<{ day: string; price_usd: string; source: string }>>,
  fromDay: string,
  toDay: string,
): Promise<Map<string, DailyPrice>> {
  const res = await exec(
    `SELECT to_char(price_day, 'YYYY-MM-DD') AS day, price_usd::text AS price_usd, source
       FROM skynet.xdc_price_daily
      WHERE price_day BETWEEN $1::date AND $2::date`,
    [fromDay, toDay],
  );
  const out = new Map<string, DailyPrice>();
  for (const r of res.rows) {
    const p = Number(r.price_usd);
    if (Number.isFinite(p) && p > 0) out.set(r.day, { priceUsd: p, source: r.source });
  }
  return out;
}
