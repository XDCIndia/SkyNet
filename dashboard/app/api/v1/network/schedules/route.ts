/**
 * GET /api/v1/network/schedules (#1266)
 *
 * Every chain the network-upgrades page can show: built-in schedules,
 * uploaded genesis files, and chains SkyNet has seen nodes for
 * (source 'none' = no schedule yet; an admin can upload its genesis).
 */
import { NextResponse } from 'next/server';
import { listScheduleChains } from '@/lib/network-schedules';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const chains = await listScheduleChains();
    return NextResponse.json(
      { success: true, data: { chains }, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('network schedules error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to list networks' }, { status: 500 });
  }
}
