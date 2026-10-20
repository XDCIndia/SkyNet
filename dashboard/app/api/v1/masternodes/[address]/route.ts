import { NextRequest, NextResponse } from 'next/server';
import { fetchCandidateDetail } from '@/lib/masternode';
import { getMasternodeEmptyBlocks } from '@/lib/proposer-empty-blocks';

/**
 * GET /api/v1/masternodes/[address]
 * Returns detailed info for a single masternode
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> }
) {
  try {
    const { address } = await params;
    
    if (!address) {
      return NextResponse.json(
        { 
          success: false,
          error: 'Address is required',
        },
        { status: 400 }
      );
    }
    
    const detail = await fetchCandidateDetail(undefined, address);
    
    if (!detail) {
      return NextResponse.json(
        { 
          success: false,
          error: 'Masternode not found',
        },
        { status: 404 }
      );
    }
    
    // Empty-block proposals (#1176); null when stats_blocks is unavailable.
    const emptyBlocks = await getMasternodeEmptyBlocks(address).catch(() => null);

    return NextResponse.json({
      success: true,
      data: { ...detail, emptyBlocks },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error fetching masternode detail:', error);
    
    return NextResponse.json(
      { 
        success: false,
        error: 'Failed to fetch masternode detail',
        message: error.message,
      },
      { status: 500 }
    );
  }
}
