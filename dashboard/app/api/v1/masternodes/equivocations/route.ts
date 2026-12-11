import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  listEquivocations,
  summarizeEquivocations,
  scanEquivocations,
} from '@/lib/equivocation-detector';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)?[0-9a-fA-F]{1,40}$/;

/**
 * GET /api/v1/masternodes/equivocations
 * Duplicate-signing / equivocation radar (Issue #736).
 *
 * Scans skynet.node_metrics for masternodes that sealed two different blocks
 * at the same height, persists new evidence to skynet.equivocation_events
 * (migration 145) and emits a critical alert with both conflicting hashes
 * for each newly recorded event.
 *
 * Query params: page, limit (<=100), address, sinceBlock,
 * scan=0 to skip the detection scan (serve recorded data only).
 *
 * Degrades gracefully: when migration 145 has not been applied the response
 * serves scan-only data with `persisted: false`.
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
    const addressParam = searchParams.get('address')?.trim() || undefined;
    const sinceBlockParam = searchParams.get('sinceBlock');
    const skipScan = searchParams.get('scan') === '0';

    if (addressParam && !ADDRESS_RE.test(addressParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid address filter' },
        { status: 400 },
      );
    }
    const sinceBlock = sinceBlockParam ? parseInt(sinceBlockParam, 10) : undefined;
    if (sinceBlockParam && (!Number.isFinite(sinceBlock) || sinceBlock! < 0)) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceBlock filter' },
        { status: 400 },
      );
    }

    // Best-effort detection scan — failures must not fail the request.
    let scanned = false;
    let scanPersisted = true;
    let newEvents = 0;
    if (!skipScan) {
      try {
        const scan = await scanEquivocations();
        scanned = true;
        scanPersisted = scan.persisted;
        newEvents = scan.newEvents.length;
      } catch (error) {
        console.warn('Equivocation radar: scan unavailable:', (error as Error).message);
      }
    }

    const result = await listEquivocations({
      limit,
      offset: (page - 1) * limit,
      address: addressParam,
      sinceBlock,
    });
    const summary = await summarizeEquivocations();

    // null => migration 145 not applied yet: degrade to scan-only payload.
    const persisted = result !== null && scanPersisted;
    const events = result?.events ?? [];
    const total = result?.total ?? 0;

    return NextResponse.json(
      {
        success: true,
        data: {
          events,
          summary: {
            eventsLast24h: summary?.eventsLast24h ?? 0,
            distinctMasternodesLast24h: summary?.distinctMasternodesLast24h ?? 0,
            totalEvents: summary?.totalEvents ?? 0,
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
      {
        headers: {
          'Cache-Control': 'no-store',
        },
      },
    );
  } catch (error: any) {
    console.error('Error fetching equivocation events:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch equivocation events' },
      { status: 500 },
    );
  }
}
