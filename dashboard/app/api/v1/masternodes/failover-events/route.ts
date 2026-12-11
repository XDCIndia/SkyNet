import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  listFailoverEvents,
  scanFailoverPairs,
  summarizeFailovers,
} from '@/lib/failover-monitor';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)?[0-9a-fA-F]{1,40}$/;

/**
 * GET /api/v1/masternodes/failover-events
 * Failover history + time-to-recover metrics for watched pairs (Issue #737).
 *
 * Returns recorded failover transitions (primary stops signing, standby
 * starts — each with a ttr_seconds value) and concurrent-signing overlaps,
 * plus aggregate TTR metrics (avg/min/max, counts, last failover). Filter
 * by masternode address and/or eventType, paginate with page/limit (<=100).
 *
 * By default one detection scan runs first (like the equivocations route);
 * pass scan=0 to serve recorded history only.
 *
 * Degrades gracefully: when migration 165 has not been applied the response
 * serves an empty history with `persisted: false`.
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
    const page = Math.max(parseInt(searchParams.get('page') || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '20', 10) || 20, 1), 100);
    const addressParam = searchParams.get('address')?.trim() || undefined;
    const eventTypeParam = searchParams.get('eventType')?.trim() || undefined;
    const skipScan = searchParams.get('scan') === '0';

    if (addressParam && !ADDRESS_RE.test(addressParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid address filter' },
        { status: 400 },
      );
    }
    if (eventTypeParam && eventTypeParam !== 'failover' && eventTypeParam !== 'concurrent_signing') {
      return NextResponse.json(
        { success: false, error: 'Invalid eventType filter (failover|concurrent_signing)' },
        { status: 400 },
      );
    }

    // Best-effort detection scan — failures must not fail the request.
    let scanned = false;
    let scanPersisted = true;
    let newEvents = 0;
    if (!skipScan) {
      try {
        const scan = await scanFailoverPairs();
        scanned = true;
        scanPersisted = scan.persisted;
        newEvents = scan.newEvents.length;
      } catch (error) {
        console.warn('Failover history: scan unavailable:', (error as Error).message);
      }
    }

    const result = await listFailoverEvents({
      limit,
      offset: (page - 1) * limit,
      address: addressParam,
      eventType: eventTypeParam as 'failover' | 'concurrent_signing' | undefined,
    });
    const summary = await summarizeFailovers(addressParam);

    // null => migration 165 not applied yet: degrade to an empty payload.
    const persisted = result !== null && scanPersisted;
    const events = result?.events ?? [];
    const total = result?.total ?? 0;

    return NextResponse.json(
      {
        success: true,
        data: {
          events,
          summary: {
            failoversTotal: summary?.failoversTotal ?? 0,
            failoversLast24h: summary?.failoversLast24h ?? 0,
            concurrentSigningTotal: summary?.concurrentSigningTotal ?? 0,
            concurrentSigningLast24h: summary?.concurrentSigningLast24h ?? 0,
            avgTtrSeconds: summary?.avgTtrSeconds ?? null,
            minTtrSeconds: summary?.minTtrSeconds ?? null,
            maxTtrSeconds: summary?.maxTtrSeconds ?? null,
            lastFailoverAt: summary?.lastFailoverAt ?? null,
          },
          scanned,
          newEvents,
          persisted,
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.max(Math.ceil(total / limit), 1),
          },
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error: any) {
    console.error('Error fetching failover events:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch failover events' },
      { status: 500 },
    );
  }
}
