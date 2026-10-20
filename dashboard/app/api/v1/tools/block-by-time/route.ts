import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { rpcCallForChain } from '@/lib/rpc';
import { findBlockByTime } from '@/lib/operator-tools';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
  ts: z.coerce.number().int().min(0).max(4_102_444_800), // unix seconds, up to year 2100
  chainId: z.coerce.number().int().positive().default(50),
});

/**
 * GET /api/v1/tools/block-by-time?ts=<unix seconds>&chainId=50
 * Nearest block at or before ts via binary search over eth_getBlockByNumber
 * (~log2(height) RPC calls). Read-only (#1131).
 */
export async function GET(request: NextRequest) {
  const parsed = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid parameters', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      { status: 400 }
    );
  }
  const { ts, chainId } = parsed.data;
  try {
    const latestHex = (await rpcCallForChain(chainId, 'eth_blockNumber', [])) as string;
    const latest = parseInt(latestHex, 16);
    const getTimestamp = async (n: number) => {
      const block = (await rpcCallForChain(chainId, 'eth_getBlockByNumber', [`0x${n.toString(16)}`, false])) as
        | { timestamp?: string }
        | null;
      if (!block?.timestamp) throw new Error(`block ${n} unavailable`);
      return parseInt(block.timestamp, 16);
    };
    const result = await findBlockByTime(getTimestamp, latest, ts);
    return NextResponse.json({ success: true, data: { chainId, ts, latest, ...result } });
  } catch (error) {
    console.error('block-by-time failed:', error);
    return NextResponse.json({ success: false, error: 'Block lookup failed' }, { status: 502 });
  }
}
