/**
 * #1175 — block propagation latency (p50/p95) bucketed by block size, gas used
 * or transaction count. Joins per-node first-seen propagation_ms
 * (skynet.block_propagation, migration 136) with skynet.chain_blocks
 * (migration 199; size_bytes from migration 281).
 */

export type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;

export const BUCKET_DIMENSIONS = ['size', 'gas', 'txs'] as const;
export type BucketDimension = (typeof BUCKET_DIMENSIONS)[number];

export function isBucketDimension(v: string): v is BucketDimension {
  return (BUCKET_DIMENSIONS as readonly string[]).includes(v);
}

/**
 * Ascending lower edges; bucket i covers [edges[i], edges[i+1]) and the last
 * bucket is open-ended. Fed to width_bucket(), which returns 1..n here because
 * every value is >= 0 = edges[0].
 */
export const BUCKET_EDGES: Record<BucketDimension, readonly number[]> = {
  size: [0, 2048, 10240, 25600, 102400],
  gas: [0, 100_000, 1_000_000, 5_000_000, 20_000_000],
  txs: [0, 1, 10, 50, 200],
};

/** Column the dimension reads. A whitelist: never interpolate request input. */
const VALUE_EXPR: Record<BucketDimension, string> = {
  size: 'cb.size_bytes',
  gas: 'cb.gas_used',
  txs: 'cb.tx_count',
};

function fmt(by: BucketDimension, n: number): string {
  if (by === 'size') return n >= 1024 ? `${n / 1024} KiB` : `${n} B`;
  if (by === 'gas') return n >= 1_000_000 ? `${n / 1_000_000}M` : n >= 1000 ? `${n / 1000}k` : `${n}`;
  return `${n}`;
}

export function bucketLabels(by: BucketDimension): string[] {
  const e = BUCKET_EDGES[by];
  return e.map((lo, i) => {
    if (i === e.length - 1) return `${fmt(by, lo)}+`;
    if (by === 'txs') return e[i + 1]! - lo === 1 ? `${lo}` : `${lo}-${e[i + 1]! - 1}`;
    return `${fmt(by, lo)} - ${fmt(by, e[i + 1]!)}`;
  });
}

export function bucketSql(by: BucketDimension): string {
  const v = VALUE_EXPR[by];
  return `
  WITH recent_blocks AS (
    SELECT DISTINCT block_number
      FROM skynet.block_propagation
     WHERE chain_id = $1
     ORDER BY block_number DESC
     LIMIT $2
  ),
  cells AS (
    SELECT DISTINCT ON (bp.node_id, bp.block_number)
           bp.node_id, bp.block_number, bp.propagation_ms
      FROM skynet.block_propagation bp
      JOIN recent_blocks rb ON rb.block_number = bp.block_number
     WHERE bp.chain_id = $1
     ORDER BY bp.node_id, bp.block_number, bp.received_at ASC
  ),
  top_nodes AS (
    SELECT node_id FROM cells GROUP BY node_id ORDER BY COUNT(*) DESC LIMIT $3
  )
  SELECT width_bucket(${v}::numeric, $4::numeric[]) AS bucket,
         COUNT(DISTINCT c.block_number)::int AS blocks,
         COUNT(*)::int AS samples,
         percentile_cont(0.5)  WITHIN GROUP (ORDER BY c.propagation_ms) AS p50_ms,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY c.propagation_ms) AS p95_ms
    FROM cells c
    JOIN top_nodes tn ON tn.node_id = c.node_id
    JOIN skynet.chain_blocks cb ON cb.chain_id = $1 AND cb.number = c.block_number
   WHERE ${v} IS NOT NULL
   GROUP BY 1
   ORDER BY 1`;
}

export interface PropagationBucket {
  label: string;
  from: number;
  blocks: number;
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

/** All buckets of the dimension, zero-filled so the table shape is stable. */
export async function propagationBuckets(
  q: QueryFn,
  by: BucketDimension,
  chainId: number,
  maxBlocks: number,
  maxNodes: number
): Promise<PropagationBucket[]> {
  const edges = BUCKET_EDGES[by];
  const res = await q(bucketSql(by), [chainId, maxBlocks, maxNodes, `{${edges.join(',')}}`]);
  const byIdx = new Map<number, any>(res.rows.map((r) => [Number(r.bucket), r]));
  return bucketLabels(by).map((label, i) => {
    const r = byIdx.get(i + 1);
    return {
      label,
      from: edges[i]!,
      blocks: r ? Number(r.blocks) : 0,
      samples: r ? Number(r.samples) : 0,
      p50Ms: r?.p50_ms == null ? null : Math.round(Number(r.p50_ms)),
      p95Ms: r?.p95_ms == null ? null : Math.round(Number(r.p95_ms)),
    };
  });
}
