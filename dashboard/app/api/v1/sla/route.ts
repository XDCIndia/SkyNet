/**
 * SLA Definitions — Issue #435
 *
 * GET  /api/v1/sla — list SLA definitions with their current-window
 *                    evaluation. Evaluates first (raising/resolving breach
 *                    alerts), matching the /api/v1/heartbeat pattern.
 * POST /api/v1/sla — create a definition. The action is appended to the
 *                    compliance audit trail (services/compliance-log).
 *
 * GET is a dashboard read (browser without Authorization is allowed);
 * POST requires a valid API key.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  createSla,
  listSlas,
  evaluateAllSlas,
  validateSlaInput,
  type CreateSlaInput,
} from '@/lib/sla';
import { logAction } from '@/services/compliance-log';
import { logger } from '@/lib/logger';

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
  }

  try {
    // Evaluate first so the listing reflects just-raised/just-resolved alerts.
    const evaluations = await evaluateAllSlas();
    const byId = new Map(evaluations.map((e) => [e.slaId, e]));
    const slas = (await listSlas()).map((def) => ({
      ...def,
      evaluation: byId.get(def.id) ?? null,
    }));
    return NextResponse.json({
      success: true,
      data: { slas, evaluatedAt: new Date().toISOString() },
    });
  } catch (error) {
    logger.error('[SLA] Failed to list definitions', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to list SLA definitions', code: 'INTERNAL_ERROR' },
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

  const validationError = validateSlaInput({
    name: body.name,
    metric: body.metric,
    comparator: body.comparator,
    threshold: body.threshold,
    targetPercent: body.targetPercent,
    windowSeconds: body.windowSeconds,
    reportSchedule: body.reportSchedule,
    nodeId: body.nodeId,
  });
  // name/metric/comparator/threshold/targetPercent/windowSeconds are required
  // on creation (validateSlaInput only checks fields that are present).
  for (const field of ['name', 'metric', 'comparator', 'threshold', 'targetPercent', 'windowSeconds']) {
    if (body[field] === undefined) {
      return NextResponse.json(
        { error: `${field} is required`, code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
  }
  if (validationError) {
    return NextResponse.json({ error: validationError, code: 'BAD_REQUEST' }, { status: 400 });
  }

  try {
    const input: CreateSlaInput = {
      name: body.name as string,
      description: typeof body.description === 'string' ? body.description : undefined,
      nodeId: (body.nodeId as string | null | undefined) ?? null,
      metric: body.metric as CreateSlaInput['metric'],
      comparator: body.comparator as CreateSlaInput['comparator'],
      threshold: Number(body.threshold),
      targetPercent: Number(body.targetPercent),
      windowSeconds: Number(body.windowSeconds),
      reportSchedule: body.reportSchedule as CreateSlaInput['reportSchedule'],
    };
    const sla = await createSla(input);

    await logAction({
      actor: auth.nodeId ?? 'api-key',
      action: 'sla_created',
      resourceType: 'sla_definition',
      resourceId: String(sla.id),
      details: { name: sla.name, metric: sla.metric, targetPercent: sla.targetPercent },
    });

    return NextResponse.json({ success: true, data: { sla } }, { status: 201 });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: `An SLA named "${String(body.name).trim()}" already exists`, code: 'CONFLICT' },
        { status: 409 }
      );
    }
    logger.error('[SLA] Failed to create definition', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to create SLA definition', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
