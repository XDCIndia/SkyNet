import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import { getClaim } from '@/lib/masternode-claims';
import {
  getIdentity,
  identityRegistryAvailable,
  upsertIdentity,
  validateIdentityInput,
  normalizeAddress,
} from '@/lib/masternode-identity';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/**
 * GET /api/v1/masternodes/[address]/identity
 * POST /api/v1/masternodes/[address]/identity
 *
 * Operator identity registry (Issue #698): moniker, avatar, website, and
 * contact for a masternode, displayed on the masternode detail page.
 *
 * GET is a public read (dashboard reads allowed, matching other v1 GETs).
 *
 * POST registers or updates an identity and requires a Bearer token
 * (authenticateRequest). The `verified` flag is only honored when the token
 * is a master API key (`permissions: ['*']`) — self-service registration
 * always lands (or stays) unverified. Re-registering with a changed contact
 * clears a previous verification so the "verified contact" badge cannot be
 * kept while silently swapping the contact.
 *
 * Degrades gracefully: when migration 150 has not been applied, GET answers
 * with `identity: null, persisted: false` and POST with a 503.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { address: rawAddress } = await params;
    if (!rawAddress || !ADDRESS_RE.test(rawAddress)) {
      return NextResponse.json(
        { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
        { status: 400 },
      );
    }

    const persisted = await identityRegistryAvailable();
    const identity = persisted ? await getIdentity(normalizeAddress(rawAddress)) : null;

    return NextResponse.json(
      {
        success: true,
        data: { address: normalizeAddress(rawAddress), identity, persisted },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  } catch (error: any) {
    console.error('Error fetching masternode identity:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch masternode identity' },
      { status: 500 },
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const { address: rawAddress } = await params;
    if (!rawAddress || !ADDRESS_RE.test(rawAddress)) {
      return NextResponse.json(
        { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
        { status: 400 },
      );
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const validation = validateIdentityInput(body ?? {});
    if (!validation.valid || !validation.value) {
      return NextResponse.json(
        { success: false, error: validation.error ?? 'Invalid identity input' },
        { status: 400 },
      );
    }

    // Only master keys may set verified=true (verified contact badge).
    const allowVerify = auth.permissions?.includes('*') === true;

    // #1157: non-master keys may only edit an identity whose address has a
    // verified ownership claim (signed-message proof of key control).
    if (!allowVerify && !(await getClaim(rawAddress))) {
      return NextResponse.json(
        {
          success: false,
          error: 'Ownership claim required - verify key control via /api/v1/masternodes/[address]/claim first',
          code: 'CLAIM_REQUIRED',
        },
        { status: 403 },
      );
    }

    const identity = await upsertIdentity(normalizeAddress(rawAddress), validation.value, {
      verified: body.verified === true,
      allowVerify,
    });

    if (!identity) {
      return NextResponse.json(
        {
          success: false,
          error: 'Identity registry unavailable — migration 150 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { address: identity.address, identity },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error registering masternode identity:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to register masternode identity' },
      { status: 500 },
    );
  }
}
