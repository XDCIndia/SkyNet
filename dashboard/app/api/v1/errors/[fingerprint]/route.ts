import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  getErrorGroupDetail,
  setErrorGroupStatus,
  type ErrorGroupStatus,
} from '@/lib/error-inbox';

/**
 * Issue #692: Errors inbox — group detail + triage.
 *
 * GET   /api/v1/errors/{fingerprint}
 *   Group detail plus the newest events (dashboard read). Anonymous callers
 *   get events without stacks — stack traces can embed internals (same
 *   optional-auth posture as /api/v1/issues, #486).
 *
 * PATCH /api/v1/errors/{fingerprint}   { status: 'open'|'resolved'|'ignored' }
 *   Triage a group (auth required). A new event on a resolved group re-opens
 *   it (see lib/error-inbox.ts).
 */

const FINGERPRINT_RE = /^[0-9a-f]{40}$/;

const PatchSchema = z.object({
  status: z.enum(['open', 'resolved', 'ignored']),
});

/** #486-style field stripping: stacks are for authenticated operators. */
function stripEventForPublic(event: any) {
  const { stack, ...rest } = event;
  return rest;
}

async function getHandler(
  request: NextRequest,
  { params }: { params: Promise<{ fingerprint: string }> }
) {
  const { fingerprint } = await params;
  if (!FINGERPRINT_RE.test(fingerprint)) {
    return NextResponse.json({ success: false, error: 'Invalid fingerprint' }, { status: 400 });
  }

  const auth = await authenticateRequest(request);
  if (!auth.valid && !isDashboardReadRequest(request)) {
    return authFailureResponse(auth);
  }

  const { group, events, tableMissing } = await getErrorGroupDetail(fingerprint);
  if (!group) {
    return NextResponse.json(
      { success: false, error: 'Error group not found', table_missing: tableMissing },
      { status: 404 }
    );
  }

  return NextResponse.json({
    success: true,
    data: {
      ...group,
      events: auth.valid ? events : events.map(stripEventForPublic),
    },
    generated_at: new Date().toISOString(),
  });
}

async function patchHandler(
  request: NextRequest,
  { params }: { params: Promise<{ fingerprint: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { fingerprint } = await params;
  if (!FINGERPRINT_RE.test(fingerprint)) {
    return NextResponse.json({ success: false, error: 'Invalid fingerprint' }, { status: 400 });
  }

  const validated = await validateBody(request, PatchSchema);
  const updated = await setErrorGroupStatus(fingerprint, validated.status as ErrorGroupStatus);
  if (!updated) {
    return NextResponse.json({ success: false, error: 'Error group not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, data: updated });
}

const wrappedGet = withErrorHandling(getHandler);
export const GET = (
  request: NextRequest,
  context: { params: Promise<{ fingerprint: string }> }
) => wrappedGet(request, context);

const wrappedPatch = withErrorHandling(patchHandler);
export const PATCH = (
  request: NextRequest,
  context: { params: Promise<{ fingerprint: string }> }
) => wrappedPatch(request, context);
