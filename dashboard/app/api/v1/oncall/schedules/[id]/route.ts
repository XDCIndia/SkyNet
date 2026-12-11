/**
 * Single On-call Schedule — Issue #637
 *
 * GET    /api/v1/oncall/schedules/:id — schedule with layers and upcoming
 *                                       overrides. Dashboard read.
 * PATCH  /api/v1/oncall/schedules/:id — partial update; passing `layers`
 *                                       replaces the layer stack wholesale
 *                                       (auth + audit trail).
 * DELETE /api/v1/oncall/schedules/:id — delete; layers and overrides cascade
 *                                       (auth + audit trail).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  getSchedule,
  updateSchedule,
  deleteSchedule,
  validateScheduleInput,
  type UpdateScheduleInput,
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
    if (!auth.valid) return authFailureResponse(auth);
  }

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid schedule id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const schedule = await getSchedule(id);
    if (!schedule) {
      return NextResponse.json({ error: 'Schedule not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: { schedule } });
  } catch (error) {
    logger.error('[OnCall] Failed to fetch schedule', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to fetch on-call schedule', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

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

  const validationError = validateScheduleInput(body, true);
  if (validationError) {
    return NextResponse.json({ error: validationError, code: 'BAD_REQUEST' }, { status: 400 });
  }
  if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
    return NextResponse.json(
      { error: 'isActive must be a boolean', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const patch: UpdateScheduleInput = {};
  if (body.name !== undefined) patch.name = body.name as string;
  if (body.description !== undefined) patch.description = body.description as string | null;
  if (body.timeZone !== undefined) patch.timeZone = body.timeZone as string;
  if (body.isActive !== undefined) patch.isActive = body.isActive as boolean;
  if (body.layers !== undefined) {
    patch.layers = (body.layers as any[]).map((layer) => ({
      rotationType: layer.rotationType ?? 'weekly',
      participants: layer.participants,
      startAt: layer.startAt,
      handoffIntervalDays: layer.handoffIntervalDays,
    }));
  }

  try {
    const schedule = await updateSchedule(id, patch);
    if (!schedule) {
      return NextResponse.json({ error: 'Schedule not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'oncall_schedule_updated',
      resourceType: 'oncall_schedule',
      resourceId: String(id),
      details: { changedFields: Object.keys(patch) },
    });

    return NextResponse.json({ success: true, data: { schedule } });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: 'An on-call schedule with that name already exists', code: 'CONFLICT' },
        { status: 409 }
      );
    }
    logger.error('[OnCall] Failed to update schedule', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to update on-call schedule', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid schedule id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const deleted = await deleteSchedule(id);
    if (!deleted) {
      return NextResponse.json({ error: 'Schedule not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'oncall_schedule_deleted',
      resourceType: 'oncall_schedule',
      resourceId: String(id),
    });

    return NextResponse.json({ success: true, data: { deleted: true, id } });
  } catch (error) {
    logger.error('[OnCall] Failed to delete schedule', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to delete on-call schedule', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
