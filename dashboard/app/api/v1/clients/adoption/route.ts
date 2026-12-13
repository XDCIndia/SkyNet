import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  buildClientAdoption,
  firstSeenKey,
  type AdoptionNodeInput,
} from '@/lib/client-adoption';

const DEFAULT_STALE_DAYS = 7;
const MAX_STALE_DAYS = 90;
// "Live" = reported within this window; matches the v_stats_* freshness model.
const LIVE_WINDOW = '15 minutes';

/**
 * GET /api/v1/clients/adoption?chain=50&staleDays=7
 *
 * Client version adoption report (issue #490): per chain, per client key,
 * a version histogram with share percentages and a stale flag for versions
 * that are at least `staleDays` behind the latest version seen on the
 * network. Aggregated network data (no per-node identifiers), so dashboard
 * read requests are allowed like /api/v1/network/health.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);

    const chainParam = searchParams.get('chain');
    let chainId: number | null = null;
    if (chainParam != null && chainParam !== '') {
      chainId = Number(chainParam);
      if (!Number.isInteger(chainId) || chainId <= 0) {
        return NextResponse.json(
          { success: false, error: 'chain must be a positive integer' },
          { status: 400 }
        );
      }
    }

    const staleDaysParam = Number(searchParams.get('staleDays') ?? DEFAULT_STALE_DAYS);
    const staleDays = Number.isFinite(staleDaysParam)
      ? Math.min(MAX_STALE_DAYS, Math.max(1, Math.floor(staleDaysParam)))
      : DEFAULT_STALE_DAYS;

    const rows = await queryAll(
      `SELECT name, chain_id, client_type, client_version
       FROM skynet.v_stats_nodes
       WHERE last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'
       ${chainId != null ? 'AND chain_id = $1' : ''}`,
      chainId != null ? [chainId] : []
    );

    const nodes: AdoptionNodeInput[] = rows.map((r: any) => ({
      chainId: r.chain_id != null ? Number(r.chain_id) : null,
      clientType: r.client_type ?? null,
      clientVersion: r.client_version ?? null,
    }));

    // First-seen history from the daily snapshot rollup (migration 103).
    // Degrade gracefully when the migration hasn't been applied yet: report
    // still returns, just with every stale flag false.
    let firstSeen = new Map<string, Date>();
    let snapshotHistory = true;
    try {
      const fsRows = await queryAll(
        `SELECT chain_id, client_key, version, MIN(snapshot_day) AS first_seen
         FROM skynet.client_version_snapshots
         GROUP BY chain_id, client_key, version`
      );
      for (const r of fsRows as any[]) {
        const d = new Date(r.first_seen);
        if (!Number.isNaN(d.getTime())) {
          firstSeen.set(firstSeenKey(Number(r.chain_id), r.client_key, r.version), d);
        }
      }
    } catch (err: any) {
      if (err?.code === '42P01') {
        snapshotHistory = false; // undefined_table — migration not applied yet
      } else {
        throw err;
      }
    }

    const report = buildClientAdoption(nodes, { staleDays, firstSeen });
    // Honor the table-missing case explicitly: no usable history → all stale
    // flags stay false and the UI can show a "history not available" note.
    report.snapshotHistory = snapshotHistory && firstSeen.size > 0;

    return NextResponse.json(
      { success: true, data: report },
      { headers: { 'Cache-Control': 'public, s-maxage=30' } }
    );
  } catch (error: any) {
    console.error('Error building client adoption report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build client adoption report' },
      { status: 500 }
    );
  }
}
