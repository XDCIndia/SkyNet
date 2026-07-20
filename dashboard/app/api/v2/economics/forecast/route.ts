import { NextRequest, NextResponse } from 'next/server';
import { getRewardForecast, normalizeAddress } from '@/lib/masternode-rewards';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v2/economics/forecast?address=0x…&epochs=48
 * Reward projection based on trailing realized on-chain rewards.
 */
export async function GET(req: NextRequest) {
  try {
    const address = req.nextUrl.searchParams.get('address') || '';
    const epochs = parseInt(req.nextUrl.searchParams.get('epochs') || '48', 10);
    const network = req.nextUrl.searchParams.get('network') || 'mainnet';

    if (!normalizeAddress(address)) {
      return NextResponse.json(
        { success: false, error: 'Invalid or missing address. Expected 0x… or xdc… format.' },
        { status: 400 }
      );
    }

    const forecast = await getRewardForecast(address, epochs, network);

    if (!forecast) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address.' },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { success: true, data: forecast },
      { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=300' } }
    );
  } catch (error) {
    console.error('Forecast error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
