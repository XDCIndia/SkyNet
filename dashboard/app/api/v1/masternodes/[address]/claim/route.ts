import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse,
  isDashboardReadRequest,
  requirePermission,
} from '@/lib/auth';
import {
  ClaimStorageUnavailableError,
  createClaimChallenge,
  getClaim,
  normalizeAddress,
  verifyClaim,
} from '@/lib/masternode-claims';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

type Ctx = { params: Promise<{ address: string }> };

function operatorIdOf(auth: { nodeId?: string; rbacIdentity?: { email: string } }): string | null {
  return auth.rbacIdentity?.email ?? auth.nodeId ?? null;
}

function badAddress() {
  return NextResponse.json(
    { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
    { status: 400 },
  );
}

function storageUnavailable() {
  return NextResponse.json(
    { success: false, error: 'Claim storage unavailable - migration 270 not applied yet' },
    { status: 503 },
  );
}

/**
 * GET /api/v1/masternodes/[address]/claim
 * Whether the masternode has a verified ownership claim (public read).
 */
export async function GET(request: NextRequest, { params }: Ctx) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) return unauthorizedResponse(auth.error);
    }
    const { address } = await params;
    if (!address || !ADDRESS_RE.test(address)) return badAddress();
    const claim = await getClaim(address);
    return NextResponse.json({
      success: true,
      data: {
        address: normalizeAddress(address),
        claimed: claim != null,
        signer: claim?.signer ?? null,
        verifiedAt: claim?.verifiedAt ?? null,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error reading masternode claim:', error);
    return NextResponse.json({ success: false, error: 'Failed to read masternode claim' }, { status: 500 });
  }
}

/**
 * POST /api/v1/masternodes/[address]/claim
 * Issue an EIP-191 challenge: random nonce, 10-minute expiry. The operator
 * signs `message` with the owner (or coinbase) key and PUTs the signature.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return unauthorizedResponse(auth.error);
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const { address } = await params;
    if (!address || !ADDRESS_RE.test(address)) return badAddress();

    const challenge = await createClaimChallenge(address, operatorIdOf(auth));
    return NextResponse.json({
      success: true,
      data: { address: normalizeAddress(address), ...challenge },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof ClaimStorageUnavailableError) return storageUnavailable();
    console.error('Error issuing masternode claim challenge:', error);
    return NextResponse.json({ success: false, error: 'Failed to issue claim challenge' }, { status: 500 });
  }
}

/**
 * PUT /api/v1/masternodes/[address]/claim
 * Body: { nonce, signature }. Verifies the signature recovers to the owner
 * (0x88 validator contract) or coinbase, burns the nonce and stores the claim.
 */
export async function PUT(request: NextRequest, { params }: Ctx) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return unauthorizedResponse(auth.error);
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const { address } = await params;
    if (!address || !ADDRESS_RE.test(address)) return badAddress();

    let body: { nonce?: unknown; signature?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }
    if (typeof body?.nonce !== 'string' || typeof body?.signature !== 'string') {
      return NextResponse.json(
        { success: false, error: 'nonce and signature are required strings' },
        { status: 400 },
      );
    }

    const result = await verifyClaim(address, body.nonce, body.signature.trim(), operatorIdOf(auth));
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    }
    return NextResponse.json({
      success: true,
      data: result.claim,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof ClaimStorageUnavailableError) return storageUnavailable();
    console.error('Error verifying masternode claim:', error);
    return NextResponse.json({ success: false, error: 'Failed to verify masternode claim' }, { status: 500 });
  }
}
