import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse, requirePermission } from '@/lib/auth';
import {
  buildOnboardingPlan,
  validateNodeName,
  type OnboardingNetwork,
} from '@/lib/onboarding';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/onboarding/plan
 *
 * Generates the onboarding artifacts (docker compose, join script, agent
 * install snippet) for a new node, with the ethstats shared secret prefilled
 * (#475).
 *
 * SECURITY: the response embeds ETHSTATS_WS_SECRET, so this route is gated
 * on a MASTER API key (permissions '*') — node-scoped keys and anonymous
 * callers are refused. The secret is never written to the DB or logs here;
 * it only crosses the wire, TLS-encrypted, to the authenticated operator.
 * Responses are marked no-store so intermediaries/browsers don't cache them.
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;
  if (!auth.permissions?.includes('*')) {
    return forbiddenResponse('Onboarding plan generation requires an operator API key');
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }

  const raw = (body ?? {}) as Record<string, unknown>;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const nameError = validateNodeName(name);
  if (nameError) {
    return NextResponse.json(
      { success: false, error: nameError, code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }
  const network: OnboardingNetwork = raw.network === 'apothem' ? 'apothem' : 'mainnet';

  // First pipe-delimited secret is the primary one new nodes should use.
  const secret = (process.env.ETHSTATS_WS_SECRET || '').split('|').filter(Boolean)[0];
  if (!secret) {
    return NextResponse.json(
      {
        success: false,
        error:
          'Onboarding is unavailable: ETHSTATS_WS_SECRET is not configured on the server',
        code: 'ONBOARDING_NOT_CONFIGURED',
      },
      { status: 503 },
    );
  }

  const plan = buildOnboardingPlan({ name, network, secret });

  return NextResponse.json(
    { success: true, plan },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
