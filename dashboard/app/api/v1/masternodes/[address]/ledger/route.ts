import { NextRequest, NextResponse } from 'next/server';
import { normalizeAddress } from '@/lib/masternode-rewards';
import { getEpochRewardLedger } from '@/lib/reward-ledger';

/**
 * GET /api/v1/masternodes/[address]/ledger
 * Issue #477 — per-epoch reward ledger: realized vs expected rewards with
 * shortfall flags. Accountant-ready per-epoch rows.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    const normalized = normalizeAddress(address || '');
    if (!normalized) {
      return NextResponse.json(
        { success: false, error: 'Invalid validator address format.' },
        { status: 400 }
      );
    }

    const limit = Math.min(parseInt(request.nextUrl.searchParams.get('limit') || '50', 10) || 50, 200);
    const ledger = await getEpochRewardLedger(normalized, limit);

    return NextResponse.json({
      success: true,
      data: {
        address: normalized,
        epochs: ledger,
        shortfalls: ledger.filter((r) => r.shortfall).length,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error fetching reward ledger:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch reward ledger', message: error.message },
      { status: 500 }
    );
  }
}
