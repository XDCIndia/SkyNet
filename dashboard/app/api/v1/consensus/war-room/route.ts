import { NextResponse } from 'next/server';
import { getWarRoomState } from '@/services/consensus-war-room';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/consensus/war-room
 * Consolidated consensus war-room state: epoch, QC, validators,
 * gap blocks, health, and fork status in a single call.
 *
 * Operator view — consumed by /war-room and the WS `consensus` channel.
 */
export async function GET() {
  try {
    const state = await getWarRoomState();

    if (!state) {
      return NextResponse.json(
        { success: false, error: 'No consensus data available yet.' },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { success: true, data: state },
      { headers: { 'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=5' } }
    );
  } catch (error) {
    console.error('War room error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
