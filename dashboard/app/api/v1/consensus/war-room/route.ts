import { NextResponse } from 'next/server';
import { getWarRoomState, type WarRoomState } from '@/services/consensus-war-room';

export const dynamic = 'force-dynamic';

const CACHE_TTL_MS = 5000;
let cachedState: { data: WarRoomState; ts: number } | null = null;

/**
 * GET /api/v1/consensus/war-room
 * Consolidated consensus war-room state: epoch, QC, validators,
 * gap blocks, health, and fork status in a single call.
 *
 * Operator view — consumed by /war-room and the WS `consensus` channel.
 */
export async function GET() {
  // #1075: short in-memory cache so repeated page loads / polls don't hammer
  // the DB while the war-room queries are expensive.
  if (cachedState && Date.now() - cachedState.ts < CACHE_TTL_MS) {
    return NextResponse.json(
      { success: true, data: cachedState.data, cached: true },
      { headers: { 'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=5' } }
    );
  }

  try {
    // #1075: hard ceiling on request duration. If the DB is slow, fail fast
    // instead of keeping the client hanging for the full statement timeout.
    const WAR_ROOM_TIMEOUT_MS = 12000;
    const state = await Promise.race([
      getWarRoomState(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('War room state aggregation timed out')), WAR_ROOM_TIMEOUT_MS)
      ),
    ]);

    if (!state) {
      return NextResponse.json(
        { success: false, error: 'No consensus data available yet.' },
        { status: 404 }
      );
    }

    cachedState = { data: state, ts: Date.now() };

    return NextResponse.json(
      { success: true, data: state },
      { headers: { 'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=5' } }
    );
  } catch (error) {
    console.error('War room error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 503 }
    );
  }
}
