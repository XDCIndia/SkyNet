import { NextRequest, NextResponse } from 'next/server';
import { getValidatorEconomics, normalizeAddress } from '@/lib/masternode-rewards';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/masternodes/[address]/economics
 * On-chain economics for an XDC validator: realized rewards (balance sampling),
 * estimated APY, missed-block cost, penalty events, reward forecast.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    const network = req.nextUrl.searchParams.get('network') || 'mainnet';
    const forecastEpochs = parseInt(req.nextUrl.searchParams.get('forecastEpochs') || '48', 10);

    if (!normalizeAddress(address)) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address. Expected 0x… or xdc… format.' },
        { status: 400 }
      );
    }

    const economics = await getValidatorEconomics(address, network, forecastEpochs);

    if (!economics) {
      return NextResponse.json(
        { success: false, error: 'Validator not found in the current candidate set.' },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { success: true, data: economics },
      { headers: { 'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=120' } }
    );
  } catch (error) {
    console.error('Economics error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
