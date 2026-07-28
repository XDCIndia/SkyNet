import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

/**
 * GET /api/v1/masternodes/[address]/promotion
 * Issue #472 — promotion-tracker status card for a candidate:
 * rank, votes, gap to the top-108 cutoff, and 7-day trend.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    if (!address) {
      return NextResponse.json(
        { success: false, error: 'Address is required' },
        { status: 400 }
      );
    }

    const addr = address.toLowerCase().replace(/^xdc/, '0x');

    // Latest snapshot for this candidate
    const latest = await query(
      `SELECT epoch, votes_xdc, rank, is_in_top108, status, cutoff_votes_xdc, snapshot_at
       FROM skynet.candidate_snapshots
       WHERE address = $1
       ORDER BY epoch DESC
       LIMIT 1`,
      [addr]
    );

    if (latest.rows.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Candidate not found in promotion snapshots' },
        { status: 404 }
      );
    }

    const row = latest.rows[0];
    const votes = parseFloat(row.votes_xdc);
    const cutoff = row.cutoff_votes_xdc !== null ? parseFloat(row.cutoff_votes_xdc) : null;
    const inTop108 = row.is_in_top108 as boolean;

    // 7-day trend: closest snapshot at/before NOW()-7d
    const trendResult = await query(
      `SELECT rank FROM skynet.candidate_snapshots
       WHERE address = $1 AND snapshot_at <= NOW() - INTERVAL '7 days'
       ORDER BY snapshot_at DESC
       LIMIT 1`,
      [addr]
    );
    const rank7dAgo: number | null = trendResult.rows[0]?.rank ?? null;
    const trend7d = rank7dAgo !== null ? rank7dAgo - row.rank : null; // +ve = improved

    return NextResponse.json({
      success: true,
      data: {
        candidateStatus: {
          address: addr,
          tier: row.status,
          epoch: row.epoch,
          rank: row.rank,
          votes,
          votesToPromote: !inTop108 && cutoff !== null ? Math.max(0, cutoff - votes + 1) : null,
          votesBufferAboveCutoff: inTop108 && cutoff !== null ? Math.max(0, votes - cutoff) : null,
          cutoffVotes: cutoff,
          trend7d,
          snapshotAt: row.snapshot_at,
        },
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error fetching promotion status:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch promotion status', message: error.message },
      { status: 500 }
    );
  }
}
