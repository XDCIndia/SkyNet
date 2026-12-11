/**
 * Current On-call Member — Issue #637
 *
 * GET /api/v1/oncall/schedules/:id/current — resolve who is on call right
 * now (active override first, otherwise the highest started layer's
 * round-robin member), the next handoff time, and the upcoming shift
 * timeline. Handoffs are computed in the schedule's time zone, so the result
 * stays correct across DST transitions. Dashboard read.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getCurrentOnCall } from '@/lib/oncall';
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
    const resolved = await getCurrentOnCall(id);
    if (!resolved) {
      return NextResponse.json({ error: 'Schedule not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      data: {
        schedule: resolved.schedule,
        current: {
          participant: resolved.current.participant,
          source: resolved.current.source,
          layerIndex: resolved.current.layerIndex,
          shiftIndex: resolved.current.shiftIndex,
          shiftStartAt: resolved.current.shiftStartAt,
          nextHandoffAt: resolved.current.nextHandoffAt,
          override: resolved.current.override,
        },
        upcoming: resolved.upcoming,
        resolvedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    logger.error('[OnCall] Failed to resolve current member', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to resolve current on-call member', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
