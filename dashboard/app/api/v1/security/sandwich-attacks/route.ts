import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  listSandwichAttacks,
  summarizeSandwichAttacks,
  scanSandwichAttacks,
} from '@/lib/sandwich-detector';
import { resolveNetwork } from '@/lib/rpc';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)?[0-9a-fA-F]{1,40}$/;

/**
 * GET /api/v1/security/sandwich-attacks
 * Sandwich-attack heuristic detection on XDC DEX swaps (Issue #744).
 *
 * Scans trailing blocks for Uniswap-V2-style router swap calldata, flags the
 * classic bracket pattern (attacker same-direction leg before a victim swap,
 * attacker opposite-direction leg after it) with a 0–100 confidence score,
 * persists findings to skynet.sandwich_attacks (migration 178) and alerts on
 * new ones.
 *
 * Query params: page, limit (<=100), address (attacker OR victim),
 * minConfidence (0-100), sinceBlock, network (mainnet|apothem, default
 * mainnet), scan=0 to skip the detection scan (serve recorded data only).
 *
 * Degrades gracefully: when migration 178 has not been applied the response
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
    const minConfidenceParam = searchParams.get('minConfidence');
    const sinceBlockParam = searchParams.get('sinceBlock');
    const network = resolveNetwork(searchParams.get('network'));
    const skipScan = searchParams.get('scan') === '0';

    if (addressParam && !ADDRESS_RE.test(addressParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid address filter' },
        { status: 400 },
      );
    }
    const minConfidence = minConfidenceParam ? parseInt(minConfidenceParam, 10) : undefined;
    if (
      minConfidenceParam &&
      (!Number.isFinite(minConfidence) || minConfidence! < 0 || minConfidence! > 100)
    ) {
      return NextResponse.json(
        { success: false, error: 'Invalid minConfidence filter' },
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
    let swapsObserved = 0;
    if (!skipScan) {
      try {
        const scan = await scanSandwichAttacks(network);
        scanned = scan.ok;
        scanPersisted = scan.persisted;
        newEvents = scan.newEvents.length;
        scannedBlocks = scan.scannedBlocks;
        swapsObserved = scan.swapsObserved;
      } catch (error) {
        console.warn('Sandwich radar: scan unavailable:', (error as Error).message);
      }
    }

    const result = await listSandwichAttacks({
      limit,
      offset: (page - 1) * limit,
      address: addressParam,
      minConfidence,
      sinceBlock,
    });
    const summary = await summarizeSandwichAttacks();

    // null => migration 178 not applied yet: degrade to scan-only payload.
    const persisted = result !== null && scanPersisted;
    const events = result?.events ?? [];
    const total = result?.total ?? 0;

    return NextResponse.json(
      {
        success: true,
        data: {
          events,
          summary: {
            attacksLast24h: summary?.attacksLast24h ?? 0,
            criticalLast24h: summary?.criticalLast24h ?? 0,
            distinctAttackersLast24h: summary?.distinctAttackersLast24h ?? 0,
            totalAttacks: summary?.totalAttacks ?? 0,
          },
          scanned,
          scannedBlocks,
          swapsObserved,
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
    console.error('Error fetching sandwich-attack findings:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch sandwich-attack findings' },
      { status: 500 },
    );
  }
}
