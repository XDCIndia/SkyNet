import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  listPenaltyEvents,
  summarizePenaltyEvents,
  syncPenaltiesFromChain,
  PenaltyEventType,
} from '@/lib/penalty-tracker';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)?[0-9a-fA-F]{1,40}$/;

/**
 * GET /api/v1/masternodes/penalties
 * Penalty / slashing radar (Issue #471).
 *
 * Returns penalty transition events ('penalized' / 'released') derived from
 * chain data: the live penalized set from XDPoS_getMasternodesByNumber is
 * diffed against recorded state and new transitions are persisted to
 * skynet.penalty_events (migration 105) on a best-effort basis.
 *
 * Query params: page, limit (<=100), address, type (penalized|released),
 * sinceEpoch, live=0 to skip the chain sync.
 *
 * Degrades gracefully: when the RPC is unreachable the response serves
 * recorded data with `chainAvailable: false`; when migration 105 has not
 * been applied it serves chain-only data with `persisted: false`.
 */
export async function GET(request: NextRequest) {
  try {
    // Authenticate request (dashboard reads allowed, matching other v1 GETs)
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const page = Math.max(parseInt(searchParams.get('page') || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '20', 10) || 20, 1), 100);
    const typeParam = searchParams.get('type');
    const addressParam = searchParams.get('address')?.trim() || undefined;
    const sinceEpochParam = searchParams.get('sinceEpoch');
    const skipLive = searchParams.get('live') === '0';

    if (typeParam && typeParam !== 'penalized' && typeParam !== 'released') {
      return NextResponse.json(
        { success: false, error: 'Invalid type filter (expected penalized|released)' },
        { status: 400 },
      );
    }
    if (addressParam && !ADDRESS_RE.test(addressParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid address filter' },
        { status: 400 },
      );
    }
    const sinceEpoch = sinceEpochParam ? parseInt(sinceEpochParam, 10) : undefined;
    if (sinceEpochParam && (!Number.isFinite(sinceEpoch) || sinceEpoch! < 0)) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceEpoch filter' },
        { status: 400 },
      );
    }

    // Best-effort chain sync — RPC failures must not fail the request.
    let chainAvailable = false;
    let chainPersisted = true;
    let chainEpoch: number | null = null;
    let penalizedNow: string[] = [];
    if (!skipLive) {
      try {
        const sync = await syncPenaltiesFromChain();
        chainAvailable = true;
        chainPersisted = sync.persisted;
        chainEpoch = sync.epoch;
        penalizedNow = sync.penalizedNow;
      } catch (error) {
        console.warn('Penalty radar: chain sync unavailable:', (error as Error).message);
      }
    }

    const result = await listPenaltyEvents({
      limit,
      offset: (page - 1) * limit,
      address: addressParam,
      eventType: typeParam as PenaltyEventType | undefined,
      sinceEpoch,
    });
    const summary = await summarizePenaltyEvents();

    // null => migration 105 not applied yet: degrade to chain-only payload.
    const persisted = result !== null && chainPersisted;
    const events = result?.events ?? [];
    const total = result?.total ?? 0;

    return NextResponse.json(
      {
        success: true,
        data: {
          events,
          summary: {
            penalizedNow: penalizedNow.length,
            penalizedLast24h: summary?.penalizedLast24h ?? 0,
            releasedLast24h: summary?.releasedLast24h ?? 0,
            distinctPenalizedLast24h: summary?.distinctPenalizedLast24h ?? 0,
          },
          chainAvailable,
          chainEpoch,
          persisted,
          // Per-slot missed-seal data is not available from public RPC;
          // see docs gap note in lib/penalty-tracker.ts.
          granularity: 'epoch',
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.max(Math.ceil(total / limit), 1),
          },
        },
        timestamp: new Date().toISOString(),
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
        },
      },
    );
  } catch (error: any) {
    console.error('Error fetching penalty events:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch penalty events' },
      { status: 500 },
    );
  }
}
