import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queryAll } from '@/lib/db';
import { buildSnapshotRows, type AdoptionNodeInput } from '@/lib/client-adoption';

export const dynamic = 'force-dynamic';

// "Live" = reported within this window; matches the adoption endpoint.
const LIVE_WINDOW = '15 minutes';

function isAuthorized(request: NextRequest): boolean {
  // Fail closed when unset — same posture as /api/cron/cleanup (#536).
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authHeader = request.headers.get('authorization');
  const expected = `Bearer ${cronSecret}`;
  const authBuf = Buffer.from(authHeader ?? '');
  const expectedBuf = Buffer.from(expected);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

/**
 * POST /api/cron/client-version-snapshot
 *
 * Daily rollup for the client version adoption tracker (issue #490): folds
 * the live fleet (v_stats_nodes) into per-(chain, client, version, source)
 * counts and upserts one row per combination into
 * skynet.client_version_snapshots. Idempotent within a day (ON CONFLICT on
 * the snapshot_day unique key), so a repeated call the same day just
 * refreshes counts.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/client-version-snapshot \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[ClientVersionSnapshot] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rows = await queryAll(
      `SELECT name, chain_id, client_type, client_version
       FROM skynet.v_stats_nodes
       WHERE last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'`
    );

    const nodes: Array<AdoptionNodeInput & { name: string | null }> = rows.map((r: any) => ({
      name: r.name ?? null,
      chainId: r.chain_id != null ? Number(r.chain_id) : null,
      clientType: r.client_type ?? null,
      clientVersion: r.client_version ?? null,
    }));

    const snapshots = buildSnapshotRows(nodes);

    let written = 0;
    for (const s of snapshots) {
      await queryAll(
        `INSERT INTO skynet.client_version_snapshots
           (snapshot_day, snapshot_at, chain_id, client_key, version, node_count, source)
         VALUES (CURRENT_DATE, NOW(), $1, $2, $3, $4, $5)
         ON CONFLICT (snapshot_day, chain_id, client_key, version, source)
         DO UPDATE SET node_count = EXCLUDED.node_count, snapshot_at = NOW()`,
        [s.chainId, s.clientKey, s.version, s.nodeCount, s.source]
      );
      written += 1;
    }

    return NextResponse.json({
      success: true,
      snapshotsWritten: written,
      nodesCounted: nodes.length,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[ClientVersionSnapshot] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
