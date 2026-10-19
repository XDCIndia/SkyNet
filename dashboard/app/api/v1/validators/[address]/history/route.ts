import { NextRequest, NextResponse } from 'next/server';
import { getValidatorHistory, normalizeValidatorAddress } from '@/services/validator-score';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v2/validators/[address]/history?days=30
 * Public time-series of validator performance and stake.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    const days = parseInt(req.nextUrl.searchParams.get('days') || '30', 10);

    if (!normalizeValidatorAddress(address)) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address. Expected 0x… or xdc… format.' },
        { status: 400 }
      );
    }

    const history = await getValidatorHistory(address, days);

    if (!history) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address.' },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { success: true, data: { address: address.toLowerCase(), days, points: history } },
      { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=300' } }
    );
  } catch (error) {
    console.error('Validator history error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
