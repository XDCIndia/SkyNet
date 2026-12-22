import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { isKnownChainId } from '@/lib/chains';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { getPqStatus } from '@/lib/pq-status';

/**
 * GET /api/v1/chain/pq-status?chainId=
 * Per-layer post-quantum status with measured evidence (#1268).
 * 400 on missing/invalid/unknown chainId. Cached 60 s in memory.
 */
export async function GET(request: NextRequest) {
  const raw = new URL(request.url).searchParams.get('chainId');
  const chainId = Number(raw);
  if (!raw || !Number.isInteger(chainId) || chainId <= 0) {
    return NextResponse.json({ error: 'Missing or invalid chainId', code: 'BAD_PARAM' }, { status: 400 });
  }
  if (!(await isKnownChainId(chainId)) && !(chainId in PQ_DECLARATIONS)) {
    return NextResponse.json({ error: 'Unknown chainId', code: 'UNKNOWN_CHAIN_ID' }, { status: 400 });
  }
  try {
    return NextResponse.json({ success: true, data: await getPqStatus(chainId) });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? 'PQ status error', code: 'PQ_STATUS_ERROR' }, { status: 502 });
  }
}
