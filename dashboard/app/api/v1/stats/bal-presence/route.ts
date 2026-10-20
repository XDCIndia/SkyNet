import { NextRequest, NextResponse } from 'next/server';
import { parseChainIdParam } from '@/lib/validation';
import { getBalStrip } from '@/lib/bal-presence';

export const dynamic = 'force-dynamic';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

/**
 * GET /api/v1/stats/bal-presence?chainId=2030&limit=200 (#1192 G3)
 *
 * Whether each recorded header carries blockAccessListHash (EIP-7928). Blocks
 * below the chain's Amsterdam block are "pre-fork"; a post-fork header without
 * the field is "missing". `data` is null for chains with no Amsterdam block.
 * Reads skynet.block_bal_presence, filled by the opt-in BalPresence job.
 */
export async function GET(request: NextRequest) {
  try {
    const sp = new URL(request.url).searchParams;
    const chainId = parseChainIdParam(sp.get('chainId'));
    if (chainId === null) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required (a single positive integer within int32 range)' },
        { status: 400 }
      );
    }
    const raw = parseInt(sp.get('limit') || String(DEFAULT_LIMIT), 10);
    const limit = Math.min(Math.max(1, Number.isFinite(raw) ? raw : DEFAULT_LIMIT), MAX_LIMIT);
    const strip = await getBalStrip(chainId, limit);
    return NextResponse.json(
      { success: true, data: strip, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=10' } }
    );
  } catch (error: any) {
    console.error('bal-presence error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load BAL presence' }, { status: 500 });
  }
}
