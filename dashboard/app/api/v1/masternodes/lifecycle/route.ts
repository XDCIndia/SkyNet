import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  completeDueUnbonding,
  lifecycleTableAvailable,
  listLifecycleEntries,
  markWithdrawn,
  normalizeAddress,
  recordResignation,
  validateResignationInput,
} from '@/lib/masternode-lifecycle';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/masternodes/lifecycle
 * POST /api/v1/masternodes/lifecycle
 * PATCH /api/v1/masternodes/lifecycle
 *
 * Masternode lifecycle tracker (Issue #743): resignation/unbonding
 * countdown for resigning masternodes.
 *
 * GET lists lifecycle entries (default: active unbonding + withdrawable,
 * soonest unlock first) with live countdowns to the end of the 30-day
 * unlock window. Before listing, entries whose window has completed are
 * flipped to `withdrawable` and surface a one-shot alert. Query params:
 * `operator` (registry slug), `address` (candidate address),
 * `includeFinished=true` (also withdrawn/cancelled).
 *
 * POST records a resignation and requires a Bearer token. Body:
 * `{ address, owner?, operator?, resignedAt?, stakeWei? }` — resignedAt
 * defaults to now; unlock_at = resignedAt + UNBONDING_PERIOD_DAYS (default
 * 30). One row per address: re-resigning restarts the cycle.
 *
 * PATCH marks an entry withdrawn: `{ address }` — only valid from
 * unbonding/withdrawable.
 *
 * Degrades gracefully: when migration 171 has not been applied, GET answers
 * with `entries: [], persisted: false` and POST/PATCH with a 503.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const persisted = await lifecycleTableAvailable();

    let entries: Awaited<ReturnType<typeof listLifecycleEntries>> = [];
    if (persisted) {
      // Surface completions lazily: flip due entries to withdrawable (+alert).
      await completeDueUnbonding();

      const url = new URL(request.url);
      const operator = url.searchParams.get('operator')?.trim().toLowerCase() || undefined;
      const addressRaw = url.searchParams.get('address');
      const address = addressRaw != null ? normalizeAddress(addressRaw) || undefined : undefined;
      const includeFinished = url.searchParams.get('includeFinished') === 'true';

      entries = await listLifecycleEntries({
        operatorSlug: operator,
        addresses: address != null ? [address] : undefined,
        includeFinished,
      });
    }

    return NextResponse.json(
      {
        success: true,
        data: { entries: entries ?? [], persisted },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  } catch (error: any) {
    console.error('Error listing masternode lifecycle entries:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to list masternode lifecycle entries' },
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

    const validation = validateResignationInput(body ?? {});
    if (!validation.valid || !validation.value) {
      return NextResponse.json(
        { success: false, error: validation.error ?? 'Invalid resignation input' },
        { status: 400 },
      );
    }

    const record = await recordResignation(validation.value);
    if (!record) {
      return NextResponse.json(
        {
          success: false,
          error: 'Masternode lifecycle tracker unavailable — migration 171 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { entry: record },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error recording masternode resignation:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to record masternode resignation' },
      { status: 500 },
    );
  }
}

export async function PATCH(request: NextRequest) {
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

    const address = normalizeAddress(typeof body?.address === 'string' ? body.address : '');
    if (address === '') {
      return NextResponse.json(
        { success: false, error: 'address is required' },
        { status: 400 },
      );
    }

    const updated = await markWithdrawn(address);
    if (!updated) {
      const persisted = await lifecycleTableAvailable();
      if (!persisted) {
        return NextResponse.json(
          {
            success: false,
            error: 'Masternode lifecycle tracker unavailable — migration 171 not applied yet',
            persisted: false,
          },
          { status: 503 },
        );
      }
      return NextResponse.json(
        { success: false, error: 'No active lifecycle entry for this address' },
        { status: 404 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { address, status: 'withdrawn' },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error marking masternode withdrawal:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to mark masternode withdrawal' },
      { status: 500 },
    );
  }
}
