import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';

/**
 * GET /api/v1/masternodes/leaderboard
 * Issue #472 — candidates ranked by staked votes vs the top-108 cutoff.
 *
 * Query params:
 *   around=<address>  — return the ±10 rank window around this candidate
 *   limit=<n>         — rows to return (default 150, max 300)
 *
 * Operator-registered nodes (matched by coinbase) are flagged with `isOwn`.
 */
export async function GET(request: NextRequest) {
  try {
    const around = request.nextUrl.searchParams.get('around');
    const limit = Math.min(parseInt(request.nextUrl.searchParams.get('limit') || '150', 10) || 150, 300);

    // Latest snapshotted epoch
    const epochResult = await query(
      `SELECT MAX(epoch) AS epoch FROM skynet.candidate_snapshots WHERE network = 'mainnet'`
    );
    const epoch: number | null = epochResult.rows[0]?.epoch ?? null;
    if (epoch === null) {
      return NextResponse.json({
        success: true,
        data: { epoch: null, cutoffVotes: null, candidates: [], ownAddresses: [] },
        timestamp: new Date().toISOString(),
      });
    }

    let rows: any[];
    if (around) {
      const addr = around.toLowerCase().replace(/^xdc/, '0x');
      rows = (await query(
        `WITH target AS (
           SELECT rank FROM skynet.candidate_snapshots
           WHERE network = 'mainnet' AND epoch = $1 AND address = $2
         )
         SELECT s.address, s.votes_xdc, s.rank, s.is_in_top108, s.status, s.cutoff_votes_xdc
         FROM skynet.candidate_snapshots s, target t
         WHERE s.network = 'mainnet' AND s.epoch = $1
           AND s.rank BETWEEN t.rank - 10 AND t.rank + 10
         ORDER BY s.rank`,
        [epoch, addr]
      )).rows;
    } else {
      rows = (await query(
        `SELECT address, votes_xdc, rank, is_in_top108, status, cutoff_votes_xdc
         FROM skynet.candidate_snapshots
         WHERE network = 'mainnet' AND epoch = $1
         ORDER BY rank
         LIMIT $2`,
        [epoch, limit]
      )).rows;
    }

    // Operator-registered coinbases for own-node highlighting
    const ownResult = await query(
      `SELECT DISTINCT LOWER(coinbase) AS coinbase
       FROM skynet.nodes
       WHERE coinbase IS NOT NULL AND coinbase != '' AND is_active = true`
    );
    const ownAddresses = new Set<string>(ownResult.rows.map((r: any) => r.coinbase));

    const cutoff = rows[0]?.cutoff_votes_xdc !== null && rows[0]?.cutoff_votes_xdc !== undefined
      ? parseFloat(rows[0].cutoff_votes_xdc) : null;

    return NextResponse.json({
      success: true,
      data: {
        epoch,
        cutoffVotes: cutoff,
        candidates: rows.map((r: any) => ({
          address: r.address,
          votes: parseFloat(r.votes_xdc),
          rank: r.rank,
          isInTop108: r.is_in_top108,
          status: r.status,
          isOwn: ownAddresses.has(r.address),
        })),
        ownAddresses: [...ownAddresses],
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error fetching masternode leaderboard:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch leaderboard', message: error.message },
      { status: 500 }
    );
  }
}
