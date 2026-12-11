import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  listPairs,
  scanFailoverPairs,
  upsertPair,
  validatePairInput,
} from '@/lib/failover-monitor';
import { normalizeAddress } from '@/lib/sealing-accountability';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/**
 * GET /api/v1/masternodes/failover-pairs
 * POST /api/v1/masternodes/failover-pairs
 *
 * Failover-pair registry (Issue #737): operators declare a primary and a
 * standby node (ethstats node names) serving one masternode identity, so
 * SkyNet can alert on concurrent signing (double-sign precursor) and track
 * failover events with time-to-recover.
 *
 * GET lists registered pairs. By default it also runs one detection scan
 * (sample both nodes' signing state, record new failover / concurrent-
 * signing events) — pass scan=0 to read the registry only. Dashboard reads
 * allowed, matching other v1 GETs.
 *
 * POST registers or updates the pair for a masternode and requires a Bearer
 * token (authenticateRequest). Body: { masternode, primaryNode,
 * standbyNode, label?, enabled?, detectionWindowSecs? }. One pair per
 * masternode identity; re-posting updates the config and preserves the
 * detection cursor unless the node names changed.
 *
 * Degrades gracefully: when migration 165 has not been applied, GET answers
 * with `pairs: [], persisted: false` and POST with a 503.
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
    const skipScan = searchParams.get('scan') === '0';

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
        console.warn('Failover-pair monitor: scan unavailable:', (error as Error).message);
      }
    }

    const pairs = await listPairs();
    // null => migration 165 not applied yet: degrade to an empty registry.
    const persisted = pairs !== null && scanPersisted;

    return NextResponse.json(
      {
        success: true,
        data: {
          pairs: pairs ?? [],
          scanned,
          newEvents,
          persisted,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error: any) {
    console.error('Error fetching failover pairs:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch failover pairs' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const masternode = typeof body?.masternode === 'string' ? body.masternode.trim() : '';
    if (!ADDRESS_RE.test(masternode)) {
      return NextResponse.json(
        { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
        { status: 400 },
      );
    }

    const validation = validatePairInput(body ?? {});
    if (!validation.valid || !validation.value) {
      return NextResponse.json(
        { success: false, error: validation.error ?? 'Invalid pair input' },
        { status: 400 },
      );
    }

    const pair = await upsertPair(normalizeAddress(masternode) ?? masternode, validation.value);

    if (!pair) {
      return NextResponse.json(
        {
          success: false,
          error: 'Failover-pair registry unavailable — migration 165 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { pair },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error registering failover pair:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to register failover pair' },
      { status: 500 },
    );
  }
}
