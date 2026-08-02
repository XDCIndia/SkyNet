import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { buildMaskedKeyedMap } from '@/lib/mask-ip';
import { isValidChainId } from '@/lib/validation';

export const dynamic = 'force-dynamic';

/** 15-minute buckets, matching the trailing-24h baseline window described in
 *  lib/stats-underperformance.ts's Signal B header comment. */
const BUCKET_SECONDS = 900;
const CURRENT_WINDOW = '30 minutes';
const BASELINE_WINDOW = '24 hours';

interface BaselineRow {
  name: string;
  chain_id: number;
  current_coverage: string | null;
  current_propagation: string | null;
  baseline_coverage: string | null;
  baseline_propagation: string | null;
  bucket_count: string | number;
}

const MAX_CHAIN_IDS = 50;

/**
 * GET /api/v1/stats/node-baselines?chainIds=50,51,34093
 *
 * The server-side half of the #913 phase-3 underperformance wiring:
 * per-node Signal B inputs (coverage/propagation vs each node's OWN trailing
 * 24h baseline, from `skynet.block_propagation`). Everything else the
 * verdict needs (chain liveness, the true tip, block period) is already on
 * the client via the `nodes`/`blocks` WS payloads — see
 * `lib/stats-underperformance.ts` `buildChainVerdictContext`'s doc comment
 * for why no route is needed for that half.
 *
 * Deliberately does NOT touch lib/stats-payload.ts (shared by SSR and
 * ws-server.ts) — standalone client-fetched route, same precedent as phase
 * 2's `/api/v1/stats/xdpos-panel`.
 *
 * Response is keyed `${chainId}:${name}` rather than by `nodeRowKey` (which
 * needs `ip`, and the WS payload's `ip` is masked/frequently null for the
 * anon variant — see lib/stats-freshness.ts nodeRowKey's own doc comment).
 * `skynet.nodes` has a UNIQUE(name, chain_id) constraint (schema-skynet.sql
 * `nodes_name_chain_key`), so this key is guaranteed unique at the source;
 * the client re-keys onto `nodeRowKey(node)` when wiring the response into
 * StatsNodeTable's `nodeBaselines` prop.
 *
 * #957 (second instance) — this is the SAME raw-name-vs-masked-name key
 * mismatch `node-advancement` (#958) fixed: the client
 * (app/stats/StatsPageContent.tsx `nodeBaselines`) looks this map up as
 * `rawBaselines[\`${n.chainId}:${n.name}\`]`, where `n.name` comes from the
 * anon WS `nodes` payload with embedded IPs masked (`maskEmbeddedIps`,
 * lib/mask-ip.ts, applied at lib/stats-payload.ts:107) — but was NOT masked
 * for an admin-token viewer on the same page (`maskIps = false` is that
 * function's default). Keying this route only on the raw `skynet.nodes.name`
 * meant Signal B's own-baseline comparison never resolved for anonymous
 * viewers for any node whose name embeds its host IP (verified live: chain
 * 50's one `block_propagation`-covered node keys as
 * `50:xdc01-mainnet-snapfull-1.17.3-stable-02ebae0d-95.217.112.125`, while
 * the anon client asks for `…95.217.112.x` — never matches). Fixed with the
 * exact same approach node-advancement used, via the shared
 * `buildMaskedKeyedMap` helper (lib/mask-ip.ts): every row claims BOTH its
 * raw-name and masked-name key, with a collision guard that DROPS (never
 * merges) any key two different raw names both claim, so the client falls
 * back to its existing not-measured wording rather than attributing one
 * node's baseline to another. Masking-only would fix anonymous viewers
 * while silently breaking admin-token ones, who join on the raw name — do
 * not narrow this to masked-only.
 *
 * Coverage is `(this node's distinct blocks reported in a 15-min bucket) /
 * (distinct blocks ANY node on the chain reported in that bucket)` — a
 * self-consistent proxy for "how complete is this node's reporting", used
 * identically for both the current window and the baseline so the ratio
 * stays self-relative (never an absolute threshold — see that module's
 * governing rule). `bucket_count` is the number of 15-min baseline buckets
 * with data; the client (`evaluateVsOwnBaseline`) is the one place that
 * decides whether that count clears `MIN_BASELINE_BUCKETS` — this route
 * never applies that threshold itself.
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
          // #981: isValidChainId bounds at Postgres `integer`. Number.isInteger
          // alone let 1e21 through to a bigint comparison, so an oversized entry
          // returned a Postgres 500 instead of the 400 below.
          .filter(isValidChainId)
      )
    ).slice(0, MAX_CHAIN_IDS);

    if (chainIds.length === 0) {
      return NextResponse.json(
        { success: false, error: 'chainIds must contain at least one positive integer chain id' },
        { status: 400 }
      );
    }

    const rows = await queryAll<BaselineRow>(
      `
      WITH buckets AS (
        SELECT
          bp.node_id,
          bp.chain_id,
          to_timestamp(floor(extract(epoch FROM bp.received_at) / $2) * $2) AS bucket_start,
          bp.block_number,
          bp.propagation_ms
        FROM skynet.block_propagation bp
        WHERE bp.chain_id = ANY($1::int[])
          AND bp.received_at >= now() - interval '${BASELINE_WINDOW}'
      ),
      chain_bucket_totals AS (
        SELECT chain_id, bucket_start, COUNT(DISTINCT block_number) AS total_blocks
        FROM buckets
        GROUP BY chain_id, bucket_start
      ),
      node_bucket AS (
        SELECT
          b.node_id,
          b.chain_id,
          b.bucket_start,
          COUNT(DISTINCT b.block_number) AS node_blocks,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY b.propagation_ms) AS p50_ms
        FROM buckets b
        GROUP BY b.node_id, b.chain_id, b.bucket_start
      ),
      ratio AS (
        SELECT
          nb.node_id,
          nb.chain_id,
          nb.bucket_start,
          nb.p50_ms,
          nb.node_blocks::numeric / NULLIF(cbt.total_blocks, 0) AS coverage
        FROM node_bucket nb
        JOIN chain_bucket_totals cbt
          ON cbt.chain_id = nb.chain_id AND cbt.bucket_start = nb.bucket_start
      ),
      current_agg AS (
        SELECT
          node_id,
          chain_id,
          avg(coverage) AS current_coverage,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY p50_ms) AS current_propagation
        FROM ratio
        WHERE bucket_start >= now() - interval '${CURRENT_WINDOW}'
        GROUP BY node_id, chain_id
      ),
      baseline_agg AS (
        SELECT
          node_id,
          chain_id,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY coverage) AS baseline_coverage,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY p50_ms) AS baseline_propagation,
          COUNT(*) AS bucket_count
        FROM ratio
        WHERE bucket_start < now() - interval '${CURRENT_WINDOW}'
        GROUP BY node_id, chain_id
      )
      SELECT
        n.name,
        n.chain_id,
        ca.current_coverage,
        ca.current_propagation,
        ba.baseline_coverage,
        ba.baseline_propagation,
        COALESCE(ba.bucket_count, 0) AS bucket_count
      FROM skynet.nodes n
      LEFT JOIN current_agg ca ON ca.node_id = n.id AND ca.chain_id = n.chain_id
      LEFT JOIN baseline_agg ba ON ba.node_id = n.id AND ba.chain_id = n.chain_id
      WHERE n.chain_id = ANY($1::int[])
        AND (ca.node_id IS NOT NULL OR ba.node_id IS NOT NULL)
      `,
      [chainIds, BUCKET_SECONDS]
    );

    // #957 (second instance) — dual-keyed (raw name + masked name) via the
    // same shared helper node-advancement (#958) uses; see the doc comment
    // above for why both keys are required and why the collision guard
    // drops rather than merges. Shared with node-advancement via
    // `buildMaskedKeyedMap` — see lib/mask-ip.ts.
    const baselines = buildMaskedKeyedMap(
      rows.map((row) => {
        const bucketCount = Number(row.bucket_count) || 0;
        return {
          chainId: row.chain_id,
          name: row.name,
          value: {
            coverage: {
              current: row.current_coverage != null ? Number(row.current_coverage) : null,
              baseline: row.baseline_coverage != null ? Number(row.baseline_coverage) : null,
              bucketCount,
            },
            propagation: {
              current: row.current_propagation != null ? Number(row.current_propagation) : null,
              baseline: row.baseline_propagation != null ? Number(row.baseline_propagation) : null,
              bucketCount,
            },
          },
        };
      })
    );

    return NextResponse.json(
      { success: true, data: { baselines }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error: any) {
    console.error('node-baselines error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load node baselines' }, { status: 500 });
  }
}
