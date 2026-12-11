import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  listCensorshipEvents,
  summarizeCensorship,
  scanCensorship,
  type CensorshipEventType,
} from '@/lib/censorship-detector';
import { resolveNetwork } from '@/lib/rpc';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)?[0-9a-fA-F]{1,40}$/;
const EVENT_TYPES: CensorshipEventType[] = ['ordering_deviation', 'self_insertion', 'censorship'];

/**
 * GET /api/v1/masternodes/censorship
 * Tx-ordering fairness + proposer censorship radar (Issue #739).
 *
 * Samples the trailing blocks (eth_getBlockByNumber with full txs) plus the
 * live txpool, compares actual inclusion order against the expected
 * fee-descending order, flags proposer self-insertion, tracks pending
 * transactions skipped across consecutive blocks, persists new evidence to
 * skynet.censorship_events (migration 170) and emits alerts — critical for
 * censorship once the configurable skip threshold
 * (CENSORSHIP_SKIP_THRESHOLD, default 3) is reached.
 *
 * Query params: page, limit (<=100), address, type
 * (ordering_deviation|self_insertion|censorship), sinceBlock, network
 * (mainnet|apothem, default mainnet), scan=0 to skip the detection scan
 * (serve recorded data only).
 *
 * Degrades gracefully: when migration 170 has not been applied the response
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
    const typeParam = searchParams.get('type')?.trim() || undefined;
    const sinceBlockParam = searchParams.get('sinceBlock');
    const network = resolveNetwork(searchParams.get('network'));
    const skipScan = searchParams.get('scan') === '0';

    if (addressParam && !ADDRESS_RE.test(addressParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid address filter' },
        { status: 400 },
      );
    }
    if (typeParam && !EVENT_TYPES.includes(typeParam as CensorshipEventType)) {
      return NextResponse.json(
        { success: false, error: 'Invalid type filter' },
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
    let scannedBlocks = 0;
    if (!skipScan) {
      try {
        const scan = await scanCensorship(network);
        scanned = scan.ok;
        scanPersisted = scan.persisted;
        newEvents = scan.newEvents.length;
        scannedBlocks = scan.scannedBlocks;
      } catch (error) {
        console.warn('Censorship radar: scan unavailable:', (error as Error).message);
      }
    }

    const result = await listCensorshipEvents({
      limit,
      offset: (page - 1) * limit,
      address: addressParam,
      eventType: typeParam as CensorshipEventType | undefined,
      sinceBlock,
    });
    const summary = await summarizeCensorship();

    // null => migration 170 not applied yet: degrade to scan-only payload.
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
            censorshipLast24h: summary?.censorshipLast24h ?? 0,
            distinctMasternodesLast24h: summary?.distinctMasternodesLast24h ?? 0,
            totalEvents: summary?.totalEvents ?? 0,
          },
          scanned,
          scannedBlocks,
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
    console.error('Error fetching censorship events:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch censorship events' },
      { status: 500 },
    );
  }
}
