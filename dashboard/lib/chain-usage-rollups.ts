/**
 * Issue #671: Chain usage rollups — daily/weekly/monthly active and new
 * addresses.
 *
 * The ChainUsageRollups background job recomputes per-chain usage rollups
 * from the chain data indexed by the ChainIndexer job (migration 199:
 * skynet.chain_blocks + skynet.chain_transactions) into
 * skynet.chain_usage_rollups (migration 201):
 *
 *   - active_addresses — distinct from/to addresses with at least one
 *     transaction in the period bucket.
 *   - new_addresses — addresses whose first-ever appearance in the indexed
 *     data falls inside the period bucket.
 *   - tx_count — transactions in the period bucket.
 *
 * Buckets are calendar-based: day (UTC), week (date_trunc('week'), ISO 8601
 * Monday start) and month (first of the month). The rollup is a single
 * set-based full recompute upserted on (chain_id, period, period_start), so
 * repeated runs are idempotent and self-healing after reorgs rewound the
 * indexed chain. /api/v1/chain/usage serves the stored rows.
 *
 * Degradation contract (same as lib/chain-indexer.ts): when the migration
 * 199/201 tables are missing (not applied yet) the job idles quietly; any
 * other DB failure is logged and retried next cycle — the job never crashes
 * the process.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export const USAGE_ROLLUP_PERIODS = ['day', 'week', 'month'] as const;
export type UsageRollupPeriod = (typeof USAGE_ROLLUP_PERIODS)[number];

export interface ChainUsageRollupRow {
  chain_id: number;
  period: string;
  /** Bucket start rendered as YYYY-MM-DD (period_start::text). */
  period_start: string;
  active_addresses: string | number;
  new_addresses: string | number;
  tx_count: string | number;
  computed_at: string;
}

export interface RollupCycleSummary {
  /** Distinct chains present in the stored rollups after the run. */
  chainsProcessed: number;
  /** Total rollup rows stored after the run. */
  rowsStored: number;
  /** True when the run failed (non-missing-table error); retried next cycle. */
  errored: boolean;
  /** True when the migration 199/201 tables are missing (not applied yet). */
  tableMissing: boolean;
}

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

function isMissingTable(err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('does not exist');
}

// ─────────────────────────────────────────────────────────────
// Rollup recompute (single set-based upsert)
// ─────────────────────────────────────────────────────────────

/**
 * Full recompute of every (chain, period, bucket) rollup from the indexed
 * blocks/transactions. An address is "active" in a bucket when it appears
 * as from_address or to_address of a transaction whose block timestamp
 * falls in the bucket; it is "new" in the bucket containing its first-ever
 * appearance across all indexed data. Buckets with transactions but no
 * resolvable address still get a row (tx_count > 0, zero addresses).
 */
const ROLLUP_UPSERT_SQL = `
WITH addr_activity AS (
  SELECT t.chain_id, b.timestamp AS ts, t.from_address AS address
    FROM skynet.chain_transactions t
    JOIN skynet.chain_blocks b
      ON b.chain_id = t.chain_id AND b.number = t.block_number
   WHERE t.from_address IS NOT NULL AND b.timestamp IS NOT NULL
  UNION ALL
  SELECT t.chain_id, b.timestamp, t.to_address
    FROM skynet.chain_transactions t
    JOIN skynet.chain_blocks b
      ON b.chain_id = t.chain_id AND b.number = t.block_number
   WHERE t.to_address IS NOT NULL AND b.timestamp IS NOT NULL
),
tx_activity AS (
  SELECT t.chain_id, b.timestamp AS ts
    FROM skynet.chain_transactions t
    JOIN skynet.chain_blocks b
      ON b.chain_id = t.chain_id AND b.number = t.block_number
   WHERE b.timestamp IS NOT NULL
),
first_seen AS (
  SELECT chain_id, address, MIN(ts) AS first_at
    FROM addr_activity
   GROUP BY chain_id, address
),
periods (p) AS (VALUES ('day'), ('week'), ('month')),
active AS (
  SELECT a.chain_id, p.p AS period,
         date_trunc(p.p, a.ts)::date AS period_start,
         COUNT(DISTINCT a.address) AS active_addresses
    FROM addr_activity a CROSS JOIN periods p
   GROUP BY a.chain_id, p.p, date_trunc(p.p, a.ts)::date
),
fresh AS (
  SELECT f.chain_id, p.p AS period,
         date_trunc(p.p, f.first_at)::date AS period_start,
         COUNT(*) AS new_addresses
    FROM first_seen f CROSS JOIN periods p
   GROUP BY f.chain_id, p.p, date_trunc(p.p, f.first_at)::date
),
txs AS (
  SELECT x.chain_id, p.p AS period,
         date_trunc(p.p, x.ts)::date AS period_start,
         COUNT(*) AS tx_count
    FROM tx_activity x CROSS JOIN periods p
   GROUP BY x.chain_id, p.p, date_trunc(p.p, x.ts)::date
)
INSERT INTO skynet.chain_usage_rollups
  (chain_id, period, period_start, active_addresses, new_addresses, tx_count, computed_at)
SELECT x.chain_id, x.period, x.period_start,
       COALESCE(a.active_addresses, 0),
       COALESCE(n.new_addresses, 0),
       x.tx_count,
       NOW()
  FROM txs x
  LEFT JOIN active a
    ON a.chain_id = x.chain_id AND a.period = x.period AND a.period_start = x.period_start
  LEFT JOIN fresh n
    ON n.chain_id = x.chain_id AND n.period = x.period AND n.period_start = x.period_start
ON CONFLICT (chain_id, period, period_start) DO UPDATE SET
  active_addresses = EXCLUDED.active_addresses,
  new_addresses = EXCLUDED.new_addresses,
  tx_count = EXCLUDED.tx_count,
  computed_at = NOW()
`;

export interface RollupDeps {
  queryFn?: QueryFn;
}

/**
 * One rollup cycle across all indexed chains. Never throws.
 * Deps are injectable for tests; production uses lib/db.
 */
export async function runChainUsageRollups(deps: RollupDeps = {}): Promise<RollupCycleSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const summary: RollupCycleSummary = {
    chainsProcessed: 0,
    rowsStored: 0,
    errored: false,
    tableMissing: false,
  };

  try {
    await queryFn(ROLLUP_UPSERT_SQL);
    const res = await queryFn(
      `SELECT COUNT(*)::int AS rows_total,
              COUNT(DISTINCT chain_id)::int AS chains
         FROM skynet.chain_usage_rollups`
    );
    summary.rowsStored = Number(res.rows[0]?.rows_total ?? 0);
    summary.chainsProcessed = Number(res.rows[0]?.chains ?? 0);
  } catch (err: any) {
    if (isMissingTable(err)) {
      // Migration 199/201 not applied yet — idle quietly, expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    summary.errored = true;
    logger.error('[ChainUsageRollups] cycle failed',
      err instanceof Error ? err : new Error(String(err)));
  }

  return summary;
}

// ─────────────────────────────────────────────────────────────
// Read helper for /api/v1/chain/usage
// ─────────────────────────────────────────────────────────────

export interface ChainUsageFilters {
  chainId?: number;
  period: UsageRollupPeriod;
  /** Inclusive bucket-start bounds as YYYY-MM-DD. */
  from?: string;
  to?: string;
  limit: number;
}

/** Stored rollup rows for /api/v1/chain/usage and the dashboard. */
export async function getChainUsageRollups(filters: ChainUsageFilters): Promise<{
  rows: ChainUsageRollupRow[];
  storageReady: boolean;
}> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  params.push(filters.period);
  clauses.push(`period = $${params.length}`);
  if (filters.chainId !== undefined) {
    params.push(filters.chainId);
    clauses.push(`chain_id = $${params.length}`);
  }
  if (filters.from) {
    params.push(filters.from);
    clauses.push(`period_start >= $${params.length}::date`);
  }
  if (filters.to) {
    params.push(filters.to);
    clauses.push(`period_start <= $${params.length}::date`);
  }
  params.push(filters.limit);
  try {
    const res = await query(
      `SELECT chain_id, period, period_start::text AS period_start,
              active_addresses, new_addresses, tx_count, computed_at
         FROM skynet.chain_usage_rollups
        WHERE ${clauses.join(' AND ')}
        ORDER BY period_start ASC, chain_id ASC
        LIMIT $${params.length}`,
      params
    );
    return { rows: res.rows, storageReady: true };
  } catch (err: any) {
    if (!isMissingTable(err)) throw err;
    return { rows: [], storageReady: false };
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler — background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _rollupInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;

export function startChainUsageRollups(intervalMs = 5 * 60_000): void {
  if (_rollupInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    runChainUsageRollups()
      .then(() => reportJobRun('ChainUsageRollups', true))
      .catch((err) => {
        reportJobRun('ChainUsageRollups', false, err);
        logger.error('[ChainUsageRollups] cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first and the
  // ChainIndexer has a chance to index some data to roll up.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 60_000);
  _rollupInterval = setInterval(run, intervalMs);
  logger.info(`[ChainUsageRollups] rollup job started, interval=${intervalMs}ms`);
}

export function stopChainUsageRollups(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_rollupInterval) {
    clearInterval(_rollupInterval);
    _rollupInterval = null;
  }
}
