import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getClientDistribution } from '@/lib/diversity-radar';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/network/client-diversity
 * Issue #476 — PUBLIC endpoint (no auth): client type/version distribution
 * across verified nodes, 30/90-day trend, and concentration status.
 * Suitable for embedding on community sites.
 */
export async function GET(request: NextRequest) {
  try {
    const network = request.nextUrl.searchParams.get('network') || 'mainnet';
    const distribution = await getClientDistribution(network);
    const totalNodes = distribution.reduce((s, d) => s + d.nodeCount, 0);

    // 30/90-day trend from daily snapshots (share per client type over time)
    let trend: { date: string; clientType: string; share: number }[] = [];
    try {
      const days = Math.min(parseInt(request.nextUrl.searchParams.get('days') || '90', 10) || 90, 365);
      const trendResult = await query(
        `SELECT snapshot_date::text AS date, client_type, share
         FROM skynet.client_diversity_snapshots
         WHERE network = $1 AND snapshot_date > CURRENT_DATE - $2
         ORDER BY snapshot_date ASC`,
        [network, days]
      );
      trend = trendResult.rows.map((r: any) => ({
        date: r.date,
        clientType: r.client_type,
        share: parseFloat(r.share),
      }));
    } catch {
      // snapshots table may not exist yet — trend stays empty
    }

    const dominant = distribution[0] ?? null;
    const concentrationLimit = parseFloat(process.env.CLIENT_CONCENTRATION_LIMIT || '0.66');

    return NextResponse.json({
      network,
      totalVerifiedNodes: totalNodes,
      distribution: distribution.map((d) => ({
        clientType: d.clientType,
        nodeCount: d.nodeCount,
        sharePct: Math.round(d.share * 10000) / 100,
        versions: d.versions,
      })),
      concentration: {
        limitPct: concentrationLimit * 100,
        dominantClient: dominant?.clientType ?? null,
        dominantSharePct: dominant ? Math.round(dominant.share * 10000) / 100 : null,
        exceeded: dominant ? dominant.share > concentrationLimit : false,
      },
      trend,
      generatedAt: new Date().toISOString(),
    }, {
      headers: {
        // Public, cacheable, CORS-open for community-site embedding
        'Cache-Control': 'public, max-age=300',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (error: any) {
    console.error('Error fetching client diversity:', error);
    return NextResponse.json(
      { error: 'Failed to fetch client diversity', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
