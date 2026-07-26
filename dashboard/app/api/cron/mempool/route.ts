import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { sampleMempool } from '@/lib/mempool';

/**
 * Cron endpoint driving the mempool lifecycle sampler (#492).
 *
 * Configure Vercel Cron or an external scheduler to call every minute:
 * curl -X POST https://xdc.openscan.ai/api/cron/mempool \
 *   -H "Authorization: Bearer $CRON_SECRET"
 *
 * Samples txpool_content for mainnet and apothem and advances each tracked
 * tx through pending -> stuck | mined | dropped (lib/mempool.ts).
 */
export async function POST(request: NextRequest) {
  try {
    // Verify cron secret — fail closed when unset (same pattern as /api/cron/cleanup, #536).
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      console.error('[Cron Mempool] CRON_SECRET not configured — refusing to run');
      return NextResponse.json(
        { error: 'Cron not configured' },
        { status: 503 }
      );
    }
    const authHeader = request.headers.get('authorization');
    const expectedAuth = `Bearer ${cronSecret}`;
    const authBuf = Buffer.from(authHeader ?? '');
    const expectedBuf = Buffer.from(expectedAuth);
    const authorized =
      authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);

    if (!authorized) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const results = await Promise.all([
      sampleMempool('mainnet'),
      sampleMempool('apothem'),
    ]);

    return NextResponse.json({
      success: true,
      results,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Cron Mempool Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
