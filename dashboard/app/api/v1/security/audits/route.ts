/**
 * GET/POST /api/v1/security/audits
 *
 * Security audit registry + bug-bounty programs (Issue #665).
 *
 * GET is public (same precedent as /api/v1/security/scorecard) and returns
 * the merged audit registry — curated in-git audits
 * (CURATED_SECURITY_AUDITS) plus operator-registered audits from
 * skynet.security_audits (migration 207), with operator entries winning on
 * id collisions — a freshness summary (current / aging / stale / pending),
 * and the curated bug-bounty program list. When migration 207 is not
 * applied the curated registry still resolves with storageReady:false.
 *
 * POST registers (or updates) an audit —
 * { id, firm, scope, auditDate, reportUrl, status, findings?, notes? } —
 * validated server-side (lib/security-audit-registry): slug id, HTTPS
 * report URL, ISO date, status vocabulary, non-negative finding counts.
 * Auth is required because registrations write to the database; when the
 * migration is missing the request fails with 503 since there is nothing
 * useful to return without persistence.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  CURATED_BUG_BOUNTY_PROGRAMS,
  getAuditRegistry,
  registerAudit,
  validateAuditInput,
  type SecurityAuditEntry,
} from '@/lib/security-audit-registry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RegisterAuditSchema = z.object({
  id: z.string().trim().min(2).max(64),
  firm: z.string().trim().min(1).max(200),
  scope: z.string().trim().min(1).max(500),
  auditDate: z.string().trim().min(4).max(32),
  reportUrl: z.string().trim().min(8).max(2048),
  status: z.enum(['completed', 'in-progress', 'planned']),
  findings: z
    .object({
      critical: z.number().int().min(0).max(100_000).optional(),
      high: z.number().int().min(0).max(100_000).optional(),
      medium: z.number().int().min(0).max(100_000).optional(),
      low: z.number().int().min(0).max(100_000).optional(),
    })
    .nullish(),
  notes: z.string().trim().max(2000).nullish(),
});

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';
}

async function getHandler(request: NextRequest) {
  // Public read — dashboard reads allowed, matching other v1 GETs.
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
  }

  const { entries, summary, storageReady } = await getAuditRegistry();

  return NextResponse.json(
    {
      success: true,
      data: {
        storageReady,
        audits: entries,
        summary,
        bugBountyPrograms: CURATED_BUG_BOUNTY_PROGRAMS,
      },
      timestamp: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await validateBody(request, RegisterAuditSchema);

  const invalidReason = validateAuditInput(body);
  if (invalidReason) {
    throw new ValidationError(`Invalid audit registration: ${invalidReason}`);
  }

  const entry: SecurityAuditEntry = {
    id: body.id,
    firm: body.firm,
    scope: body.scope,
    auditDate: body.auditDate,
    reportUrl: body.reportUrl,
    status: body.status,
    findings: {
      critical: body.findings?.critical ?? 0,
      high: body.findings?.high ?? 0,
      medium: body.findings?.medium ?? 0,
      low: body.findings?.low ?? 0,
    },
    source: 'operator',
    ...(body.notes ? { notes: body.notes } : {}),
  };

  try {
    await registerAudit(entry);
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    return NextResponse.json(
      { success: false, error: 'Audit registry storage not available (migration 207 not applied)' },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      success: true,
      data: { audit: entry, persisted: true },
      timestamp: new Date().toISOString(),
    },
    { status: 201 },
  );
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
