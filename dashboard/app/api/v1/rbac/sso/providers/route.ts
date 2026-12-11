/**
 * ⚠️ INERT: this endpoint manages state nobody can authenticate as (#891).
 *
 * `issueSessionToken()` in lib/rbac.ts has zero callers — there is no login
 * route and no SSO callback — so no RBAC session can ever exist, and every
 * request is authorised by the env `API_KEYS` path in lib/auth.ts instead
 * (those keys carry `permissions: ['*']`). Roles and permissions created here
 * are recorded but never enforced.
 *
 * This route IS authenticated and admin-gated, so it is not an exposure. It is
 * simply unreachable in effect. See the header of lib/rbac.ts before building
 * anything that depends on RBAC actually gating access.
 *
 * RBAC SSO Providers — Issue #680
 *
 * GET /api/v1/rbac/sso/providers[?org=<slug>] → list SSO provider configs.
 *
 * POST /api/v1/rbac/sso/providers → create/update a provider
 * {org, name, protocol, issuerUrl, clientId, clientSecretRef?, isEnabled?}.
 * Secrets are stored by reference only (env var / vault key), never in
 * plaintext; issuer URLs must be HTTPS. Master key only; changes are audited.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  forbiddenResponse,
  hasPermission,
  notFoundResponse,
  unauthorizedResponse, authFailureResponse,
} from '@/lib/auth';
import { getClientIP } from '@/lib/rate-limiter';
import {
  AUDIT_ACTIONS,
  getOrganizationBySlug,
  isValidIssuerUrl,
  isValidOrgSlug,
  isValidRoleName,
  isValidSsoProtocol,
  listSsoProviders,
  recordAuditEvent,
  upsertSsoProvider,
} from '@/lib/rbac';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const orgSlug = request.nextUrl.searchParams.get('org');
    let orgId: string | undefined;
    if (orgSlug !== null) {
      if (!isValidOrgSlug(orgSlug)) {
        return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
      }
      const org = await getOrganizationBySlug(orgSlug);
      if (!org) return notFoundResponse('Organization');
      orgId = org.id;
    }

    const { rows, storageReady } = await listSsoProviders(orgId);
    return NextResponse.json({ success: true, data: { storageReady, providers: rows } });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const body = await request.json().catch(() => null);
    const orgSlug = typeof body?.org === 'string' ? body.org.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const protocol = typeof body?.protocol === 'string' ? body.protocol : '';
    const issuerUrl = typeof body?.issuerUrl === 'string' ? body.issuerUrl.trim() : '';
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
    const clientSecretRef = typeof body?.clientSecretRef === 'string' ? body.clientSecretRef.trim() : '';
    const isEnabled = body?.isEnabled === true;

    if (!isValidOrgSlug(orgSlug)) {
      return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
    }
    if (!isValidRoleName(name)) {
      return NextResponse.json(
        { success: false, error: 'Invalid provider name (lowercase alnum/hyphen, 1-64 chars)' },
        { status: 400 },
      );
    }
    if (!isValidSsoProtocol(protocol)) {
      return NextResponse.json(
        { success: false, error: 'Invalid protocol (expected oidc or saml)' },
        { status: 400 },
      );
    }
    if (!isValidIssuerUrl(issuerUrl)) {
      return NextResponse.json(
        { success: false, error: 'Invalid issuerUrl (HTTPS required)' },
        { status: 400 },
      );
    }
    if (clientId.length === 0 || clientId.length > 256) {
      return NextResponse.json({ success: false, error: 'Invalid clientId' }, { status: 400 });
    }

    const org = await getOrganizationBySlug(orgSlug);
    if (!org) return notFoundResponse('Organization');

    const provider = await upsertSsoProvider({
      orgId: org.id,
      name,
      protocol,
      issuerUrl,
      clientId,
      clientSecretRef,
      isEnabled,
    });
    await recordAuditEvent({
      orgId: org.id,
      actor: auth.nodeId ? `node:${auth.nodeId}` : 'master-key',
      action: AUDIT_ACTIONS.SSO_PROVIDER_UPSERT,
      targetType: 'sso_provider',
      targetId: provider.id,
      detail: { name: provider.name, protocol: provider.protocol, isEnabled: provider.is_enabled },
      ipAddress: getClientIP(request),
    });

    return NextResponse.json({ success: true, data: provider }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
