import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { maskEmbeddedIps } from '@/lib/mask-ip';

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
 *
 * #957 — the response is keyed on BOTH the raw `skynet.nodes.name` AND the
 * SAME masked form the anon WS payload uses (`maskEmbeddedIps`,
 * lib/mask-ip.ts, also applied at lib/stats-payload.ts:107). Two distinct
 * client populations look this map up by two different names for the same
 * node, because ws-server.ts's `nodes` channel sends a DIFFERENT name per
 * socket depending on auth (broadcastToChannel's `anon` branch):
 *   - An anonymous viewer's `nodes` payload has this node's name IP-masked —
 *     keying this route only on the raw name meant the two sides could never
 *     match for any node whose name embeds its host IP (most of the fleet),
 *     so every such node fell back to "import rate not measured" regardless
 *     of what this query found. This is the join #957 reports broken.
 *   - An operator with an admin token (sessionStorage, lib/admin-token.ts)
 *     gets the UNMASKED `nodes` payload on this same page, and its join
 *     against the raw name already worked — keying this route ONLY on the
 *     masked form would fix anonymous viewers while silently breaking that
 *     working case. Emitting both keys keeps both populations correct.
 * Do NOT un-mask the WS payload instead — the masking there is deliberate
 * (R9/R10) and this fix must not widen what a public consumer sees. Note
 * this HTTP route itself has no auth gate and already returns the raw name
 * in `AdvancementRow.name` to any caller regardless of the requester's WS
 * auth state (unchanged by this fix, and not this issue's scope) — adding a
 * masked-name key alongside the existing raw-name key exposes nothing this
 * route wasn't already returning.
 *
 * Masking is not guaranteed collision-free in general (two differently-IP'd
 * names could in principle share a masked form, or — much less likely — a
 * node literally named e.g. "foo-10.0.0.x" could collide with another
 * node's masked form). Measured against every row in `skynet.nodes` (826
 * rows, active and inactive) at the time this was written: grouping by
 * (chain_id, masked name) produced zero groups with more than one distinct
 * raw name. The collision guard below exists anyway, covering both the
 * masked-vs-masked and masked-vs-raw directions, so a future collision fails
 * safe (both keys omitted entirely, client's existing "not measured"
 * fallback applies) rather than silently attributing one node's import rate
 * to another.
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

    // #957 — every row claims TWO keys (raw-name and masked-name; see the
    // route doc comment above for why both are needed), and no key may ever
    // be silently shared between two DIFFERENT raw node names. `keyOwner`
    // records which raw name first claimed a given key; a second, different
    // raw name claiming the same key (whether via its raw or masked form) is
    // a collision, and every key touched by a collision is dropped entirely
    // (see `collidedKeys`) rather than one node's rate being attributed to
    // another. The raw-name key can never collide on its own (UNIQUE(name,
    // chain_id) on skynet.nodes), but a DIFFERENT row's masked form could
    // still land on it — `claim` catches that direction too.
    const keyOwner = new Map<string, string>();
    const collidedKeys = new Set<string>();

    const claim = (
      key: string,
      ownerName: string,
      value: { deltaBlocks: number | null; windowSeconds: number | null; bucketCount: number }
    ) => {
      const owner = keyOwner.get(key);
      if (owner !== undefined && owner !== ownerName) {
        collidedKeys.add(key);
        return;
      }
      keyOwner.set(key, ownerName);
      advancement[key] = value;
    };

    for (const row of rows) {
      const value = {
        deltaBlocks: row.delta_blocks != null ? Number(row.delta_blocks) : null,
        windowSeconds: row.window_seconds != null ? Number(row.window_seconds) : null,
        bucketCount: Number(row.bucket_count) || 0,
      };

      claim(`${row.chain_id}:${row.name}`, row.name, value);

      const maskedName = maskEmbeddedIps(row.name);
      if (maskedName !== row.name) {
        claim(`${row.chain_id}:${maskedName}`, row.name, value);
      }
    }
    for (const key of collidedKeys) {
      delete advancement[key];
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
