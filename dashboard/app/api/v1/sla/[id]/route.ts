/**
 * Single SLA Definition — Issue #435
 *
 * GET    /api/v1/sla/:id — definition + recent breach history + recent
 *                          reports. Dashboard read.
 * PATCH  /api/v1/sla/:id — partial update (auth + audit trail).
 * DELETE /api/v1/sla/:id — delete; breaches and reports cascade
 *                          (auth + audit trail).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  getSla,
  updateSla,
  deleteSla,
  listBreaches,
  listReports,
  validateSlaInput,
  type UpdateSlaInput,
} from '@/lib/sla';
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
    return NextResponse.json({ error: 'Invalid SLA id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const sla = await getSla(id);
    if (!sla) {
      return NextResponse.json({ error: 'SLA not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    const [{ breaches, total }, reports] = await Promise.all([
      listBreaches(id, { limit: 50 }),
      listReports(id),
    ]);
    return NextResponse.json({
      success: true,
      data: { sla, breaches, breachTotal: total, reports },
    });
  } catch (error) {
    logger.error('[SLA] Failed to fetch definition', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to fetch SLA definition', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return unauthorizedResponse(auth.error);

  const id = parseId((await params).id);
  if (id == null) {
    return NextResponse.json({ error: 'Invalid SLA id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON', code: 'BAD_REQUEST' }, { status: 400 });
  }

  const validationError = validateSlaInput(body);
  if (validationError) {
    return NextResponse.json({ error: validationError, code: 'BAD_REQUEST' }, { status: 400 });
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return NextResponse.json(
      { error: 'enabled must be a boolean', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const patch: UpdateSlaInput = {};
  for (const field of [
    'name', 'description', 'nodeId', 'metric', 'comparator', 'threshold',
    'targetPercent', 'windowSeconds', 'reportSchedule', 'enabled',
  ] as const) {
    if (body[field] !== undefined) (patch as Record<string, unknown>)[field] = body[field];
  }

  try {
    const sla = await updateSla(id, patch);
    if (!sla) {
      return NextResponse.json({ error: 'SLA not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'sla_updated',
      resourceType: 'sla_definition',
      resourceId: String(id),
      details: { changedFields: Object.keys(patch) },
    });

    return NextResponse.json({ success: true, data: { sla } });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: 'An SLA with that name already exists', code: 'CONFLICT' },
        { status: 409 }
      );
    }
    logger.error('[SLA] Failed to update definition', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to update SLA definition', code: 'INTERNAL_ERROR' },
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
    return NextResponse.json({ error: 'Invalid SLA id', code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const deleted = await deleteSla(id);
    if (!deleted) {
      return NextResponse.json({ error: 'SLA not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'sla_deleted',
      resourceType: 'sla_definition',
      resourceId: String(id),
    });

    return NextResponse.json({ success: true, data: { deleted: true, id } });
  } catch (error) {
    logger.error('[SLA] Failed to delete definition', {
      id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to delete SLA definition', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
