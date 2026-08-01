import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';

export const dynamic = 'force-dynamic';

/** Same bucket definition Signal B's own baseline route already uses
 *  (app/api/v1/stats/node-baselines/route.ts) — reused, not reinvented, so
 *  the MIN_BASELINE_BUCKETS threshold the client applies means the same
 *  thing in both places. */
const BUCKET_SECONDS = 900;
const WINDOW = '24 hours';

const MAX_CHAIN_IDS = 50;

interface AdvancementRow {
  name: string;
  chain_id: number;
  delta_blocks: string | number | null;
  window_seconds: string | number | null;
  bucket_count: string | number;
}

/**
 * GET /api/v1/stats/node-advancement?chainIds=50,51,20777
 *
 * #954 R1 — the server-side half of the frozen/losing-ground/syncing fix.
 * `evaluateLag` (lib/stats-underperformance.ts) used to classify every
 * lag-failing node with one sentence — "reporting to ethstats but not
 * importing" — regardless of whether its height was actually advancing.
 * Verified against the live DB: several of those nodes imported 3-24
 * million blocks in the prior 24h (bulk-syncing, not stuck). This route
 * supplies the ONE signal that was missing: each node's own observed
 * block-height advancement over a trailing window, from
 * `skynet.node_metrics` — the exact "one GROUP BY" the issue itself used to
 * derive the falsifying numbers.
 *
 * `block_height <= 0` is excluded the same way #927 already treats it
 * everywhere else in this system: ethstats' own "no height reported"
 * sentinel, never a real height. Including it would make a node that
 * briefly reports the sentinel look like it lost (or gained) millions of
 * blocks in an instant.
 *
 * `deltaBlocks`/`windowSeconds` are the actual first/last NON-ZERO sample
 * in the window (never a nominal 24h) — a node with only a few hours of
 * history yields a matching few-hour window, never a fabricated day.
 * `bucketCount` is the number of distinct 15-min buckets with a non-zero
 * sample; the CLIENT (evaluateLag) is the one place that decides whether
 * this clears `MIN_BASELINE_BUCKETS` before trusting the rate — same
 * division of responsibility as node-baselines' own `bucket_count`.
 *
 * Deliberately NOT part of lib/stats-payload.ts — standalone client-fetched
 * route, same precedent as node-baselines/xdpos-panel/observed-producers.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const raw = searchParams.get('chainIds');
    if (!raw) {
      return NextResponse.json(
        { success: false, error: 'chainIds query parameter is required (comma-separated chain ids)' },
        { status: 400 }
      );
    }

    const chainIds = Array.from(
      new Set(
        raw
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0)
      )
    ).slice(0, MAX_CHAIN_IDS);

    if (chainIds.length === 0) {
      return NextResponse.json(
        { success: false, error: 'chainIds must contain at least one positive integer chain id' },
        { status: 400 }
      );
    }

    const rows = await queryAll<AdvancementRow>(
      `
      WITH filtered AS (
        SELECT nm.node_id, n.chain_id, nm.block_height, nm.collected_at
        FROM skynet.node_metrics nm
        JOIN skynet.nodes n ON n.id = nm.node_id
        WHERE n.chain_id = ANY($1::int[])
          AND nm.collected_at >= now() - interval '${WINDOW}'
          AND nm.block_height IS NOT NULL
          AND nm.block_height > 0
      ),
      first_sample AS (
        SELECT DISTINCT ON (node_id) node_id, chain_id, block_height AS first_height, collected_at AS first_ts
        FROM filtered
        ORDER BY node_id, collected_at ASC
      ),
      last_sample AS (
        SELECT DISTINCT ON (node_id) node_id, block_height AS last_height, collected_at AS last_ts
        FROM filtered
        ORDER BY node_id, collected_at DESC
      ),
      bucket_counts AS (
        SELECT node_id,
          COUNT(DISTINCT to_timestamp(floor(extract(epoch FROM collected_at) / $2) * $2)) AS bucket_count
        FROM filtered
        GROUP BY node_id
      )
      SELECT
        n.name,
        f.chain_id,
        (l.last_height - f.first_height) AS delta_blocks,
        EXTRACT(EPOCH FROM (l.last_ts - f.first_ts)) AS window_seconds,
        bc.bucket_count
      FROM first_sample f
      JOIN last_sample l ON l.node_id = f.node_id
      JOIN bucket_counts bc ON bc.node_id = f.node_id
      JOIN skynet.nodes n ON n.id = f.node_id
      `,
      [chainIds, BUCKET_SECONDS]
    );

    const advancement: Record<
      string,
      { deltaBlocks: number | null; windowSeconds: number | null; bucketCount: number }
    > = {};

    for (const row of rows) {
      const key = `${row.chain_id}:${row.name}`;
      advancement[key] = {
        deltaBlocks: row.delta_blocks != null ? Number(row.delta_blocks) : null,
        windowSeconds: row.window_seconds != null ? Number(row.window_seconds) : null,
        bucketCount: Number(row.bucket_count) || 0,
      };
    }

    return NextResponse.json(
      { success: true, data: { advancement }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error: any) {
    console.error('node-advancement error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load node advancement' }, { status: 500 });
  }
}
