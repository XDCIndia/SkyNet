import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { getLiveMetricsUrl } from '@/lib/live-metrics';

/** GET /api/v1/chain/live-metrics?chainId= → { url } when Grafana has a page for the chain, else { url: null }. */
export async function GET(request: NextRequest) {
  const raw = new URL(request.url).searchParams.get('chainId');
  const chainId = Number(raw);
  if (!raw || !Number.isInteger(chainId) || chainId <= 0) {
    return NextResponse.json({ error: 'Missing or invalid chainId', code: 'BAD_PARAM' }, { status: 400 });
  }
  return NextResponse.json({ success: true, data: { url: await getLiveMetricsUrl(chainId) } }, { headers: { 'Cache-Control': 'public, max-age=300' } });
}
