import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getSigningGrid } from '@/lib/signing-grid';
import { normalizeAddress } from '@/lib/sealing-accountability';

export const dynamic = 'force-dynamic';

const DEFAULT_BLOCKS = 100;
const MAX_BLOCKS = 500;

/**
 * GET /api/v1/consensus/signing-grid?blocks=N&masternode=0x...
 *
 * Signing-grid data (Issue #672): per-masternode matrix of the last N blocks
 * (signed vs missed), built from skynet.node_metrics producer/gap columns —
 * the same underlying missed-block data as the gap-blocks feed.
 *
 * - `blocks` (default 100, max 500): window size in blocks.
 * - `masternode` (optional): restrict rows to a single masternode address
 *   (0x- or xdc-prefixed).
 * - Degrades gracefully: no observed blocks -> data.status = 'no_data'.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);

    const parsedBlocks = parseInt(searchParams.get('blocks') || `${DEFAULT_BLOCKS}`, 10);
    if (!Number.isInteger(parsedBlocks) || parsedBlocks < 1 || parsedBlocks > MAX_BLOCKS) {
      return NextResponse.json(
        { success: false, error: `Invalid blocks (1-${MAX_BLOCKS})` },
        { status: 400 },
      );
    }

    // Optional per-masternode filter (validated; query strings are hostile)
    let masternodeFilter: string | null = null;
    const masternodeParam = searchParams.get('masternode');
    if (masternodeParam) {
      masternodeFilter = normalizeAddress(masternodeParam);
      if (!masternodeFilter) {
        return NextResponse.json(
          { success: false, error: 'Invalid masternode address' },
          { status: 400 },
        );
      }
    }

    const grid = await getSigningGrid(parsedBlocks, masternodeFilter);

    return NextResponse.json(
      { success: true, data: grid, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=15' } },
    );
  } catch (error: any) {
    console.error('Signing grid error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 },
    );
  }
}
