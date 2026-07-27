/**
 * On-call Schedule Overrides (PTO / swaps) — Issue #637
 *
 * GET    /api/v1/oncall/schedules/:id/overrides — list non-expired overrides.
 *                                                 Dashboard read.
 * POST   /api/v1/oncall/schedules/:id/overrides — create an override. While
 *                                                 [startsAt, endsAt) covers
 *                                                 now it replaces the base
 *                                                 rotation member; it expires
 *                                                 automatically (auth + audit).
 * DELETE /api/v1/oncall/schedules/:id/overrides?overrideId=N — remove an
 *                                                 override early (auth + audit).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  createOverride,
  deleteOverride,
  getSchedule,
  listOverrides,
  validateOverrideInput,
} from '@/lib/oncall';
import { logAction } from '@/services/compliance-log';
import { logger } from '@/lib/logger';

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return unauthorizedResponse(auth.error);
  }

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid schedule id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const overrides = await listOverrides(id);
    return NextResponse.json({ success: true, data: { overrides } });
  } catch (error) {
    logger.error('[OnCall] Failed to list overrides', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to list overrides', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid schedule id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON', code: 'BAD_REQUEST' }, { status: 400 });
  }

  const validationError = validateOverrideInput(body);
  if (validationError) {
    return NextResponse.json({ error: validationError, code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    if (!(await getSchedule(id))) {
      return NextResponse.json({ error: 'Schedule not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    const override = await createOverride(id, {
      userRef: body.userRef as string,
      startsAt: body.startsAt as string,
      endsAt: body.endsAt as string,
      reason: typeof body.reason === 'string' ? body.reason : null,
    });

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'oncall_override_created',
      resourceType: 'oncall_schedule',
      resourceId: String(id),
      details: { overrideId: override.id, userRef: override.userRef, startsAt: override.startsAt, endsAt: override.endsAt },
    });

    return NextResponse.json({ success: true, data: { override } }, { status: 201 });
  } catch (error) {
    logger.error('[OnCall] Failed to create override', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to create override', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid schedule id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  const overrideId = parseId(request.nextUrl.searchParams.get('overrideId') ?? '');
  if (overrideId == null) {
    return NextResponse.json({ error: 'overrideId is required', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const deleted = await deleteOverride(id, overrideId);
    if (!deleted) {
      return NextResponse.json({ error: 'Override not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'oncall_override_deleted',
      resourceType: 'oncall_schedule',
      resourceId: String(id),
      details: { overrideId },
    });

    return NextResponse.json({ success: true, data: { deleted: true, id: overrideId } });
  } catch (error) {
    logger.error('[OnCall] Failed to delete override', {
      id,
      overrideId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to delete override', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
