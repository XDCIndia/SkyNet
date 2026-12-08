import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { parseChainIdParam } from '@/lib/validation';
import { forkStatusOf, upgradeStatus } from '@/lib/network-upgrades';
import { resolveNetworkSchedule } from '@/lib/network-schedules';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/stats/forks?chainId=2030 (#1192 G2, #1266)
 *
 * Block-gated fork schedule, with the active and next fork at the chain's
 * observed tip. Works for any chain id: the built-in schedule
 * (lib/network-upgrades.ts — eth_config returns null on XDC) or, for every
 * other chain, the one derived from its uploaded genesis
 * (POST /api/v1/network/genesis). Chains with neither return
 * `schedule: null` (not an error).
 */
export async function GET(request: NextRequest) {
  try {
    const chainId = parseChainIdParam(new URL(request.url).searchParams.get('chainId'));
    if (chainId === null) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required (a single positive integer within int32 range)' },
        { status: 400 }
      );
    }
    const schedule = await resolveNetworkSchedule(chainId);
    if (!schedule) {
      return NextResponse.json({ success: true, data: { chainId, schedule: null, source: null, tip: null, active: null, next: null } });
    }
    const row = await queryOne<{ tip: string | number | null }>(
      `SELECT number AS tip FROM skynet.stats_blocks WHERE chain_id = $1 ORDER BY number DESC LIMIT 1`,
      [chainId]
    );
    const tip = row?.tip != null ? Number(row.tip) : null;
    const status = forkStatusOf(schedule, tip);
    return NextResponse.json(
      {
        success: true,
        data: {
          chainId,
          label: status.label,
          source: schedule.source ?? 'builtin',
          blockPeriodSeconds: schedule.blockPeriodSeconds ?? null,
          tip,
          active: status.active,
          next: status.next,
          schedule: schedule.upgrades.map((u) => ({ ...u, status: upgradeStatus(u.block, tip) })),
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=10' } }
    );
  } catch (error: any) {
    console.error('forks error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load fork schedule' }, { status: 500 });
  }
}
