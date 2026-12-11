/**
 * On-call Schedules — Issue #637
 *
 * GET  /api/v1/oncall/schedules — list schedules with their layers.
 *                                 Dashboard read (browser without
 *                                 Authorization is allowed).
 * POST /api/v1/oncall/schedules — create a schedule with its initial layers
 *                                 (auth + compliance audit trail).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  createSchedule,
  listSchedules,
  validateScheduleInput,
  type CreateScheduleInput,
} from '@/lib/oncall';
import { logAction } from '@/services/compliance-log';
import { logger } from '@/lib/logger';

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
  }

  try {
    const schedules = await listSchedules();
    return NextResponse.json({ success: true, data: { schedules } });
  } catch (error) {
    logger.error('[OnCall] Failed to list schedules', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to list on-call schedules', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON', code: 'BAD_REQUEST' }, { status: 400 });
  }

  const validationError = validateScheduleInput(body);
  if (validationError) {
    return NextResponse.json({ error: validationError, code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const input: CreateScheduleInput = {
      name: body.name as string,
      description: typeof body.description === 'string' ? body.description : null,
      timeZone: typeof body.timeZone === 'string' ? body.timeZone : 'UTC',
      layers: (body.layers as any[]).map((layer) => ({
        rotationType: layer.rotationType ?? 'weekly',
        participants: layer.participants,
        startAt: layer.startAt,
        handoffIntervalDays: layer.handoffIntervalDays,
      })),
    };
    const schedule = await createSchedule(input);

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'oncall_schedule_created',
      resourceType: 'oncall_schedule',
      resourceId: String(schedule.id),
      details: { name: schedule.name, timeZone: schedule.timeZone, layers: input.layers.length },
    });

    return NextResponse.json({ success: true, data: { schedule } }, { status: 201 });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: `An on-call schedule named "${String(body.name).trim()}" already exists`, code: 'CONFLICT' },
        { status: 409 }
      );
    }
    logger.error('[OnCall] Failed to create schedule', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to create on-call schedule', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
