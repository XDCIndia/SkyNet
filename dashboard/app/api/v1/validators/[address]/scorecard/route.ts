import { NextRequest, NextResponse } from 'next/server';
import { getValidatorScorecard, normalizeValidatorAddress } from '@/services/validator-score';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v2/validators/[address]/scorecard
 * Public composite scorecard for an XDC validator (0x or xdc address).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    const network = req.nextUrl.searchParams.get('network') || 'mainnet';

    if (!normalizeValidatorAddress(address)) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address. Expected 0x… or xdc… format.' },
        { status: 400 }
      );
    }

    const scorecard = await getValidatorScorecard(address, network);

    if (!scorecard) {
      return NextResponse.json(
        { success: false, error: 'Validator not found in the current candidate set.' },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { success: true, data: scorecard },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error) {
    console.error('Scorecard error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
