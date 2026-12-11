/**
 * Operator Report Subscriptions — Issue #740
 *
 * GET  /api/v1/operator-reports — list scheduled-report subscriptions.
 * POST /api/v1/operator-reports — create a subscription (operator_id, email,
 *                                 optional dayOfMonth, slaTargetPercent).
 *
 * Subscriptions carry operator email addresses (PII), so ALL methods require
 * a valid API key — unlike most v1 GETs, this is not a dashboard read.
 *
 * Degrades gracefully: when migration 167 has not been applied, GET answers
 * with `subscriptions: [], persisted: false` and POST with a 503.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createSubscription,
  listSubscriptions,
  validateSubscriptionInput,
  type CreateSubscriptionInput,
} from '@/lib/operator-reports';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

  try {
    const subscriptions = await listSubscriptions();
    if (subscriptions == null) {
      return NextResponse.json({
        success: true,
        data: { subscriptions: [], persisted: false },
        timestamp: new Date().toISOString(),
      });
    }
    return NextResponse.json({
      success: true,
      data: { subscriptions, persisted: true },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[OperatorReports] Failed to list subscriptions', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to list report subscriptions' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  for (const field of ['operatorId', 'email']) {
    if (body[field] === undefined) {
      return NextResponse.json(
        { success: false, error: `${field} is required` },
        { status: 400 },
      );
    }
  }
  const validationError = validateSubscriptionInput({
    operatorId: body.operatorId,
    email: body.email,
    schedule: body.schedule,
    dayOfMonth: body.dayOfMonth,
    slaTargetPercent: body.slaTargetPercent,
  });
  if (validationError) {
    return NextResponse.json({ success: false, error: validationError }, { status: 400 });
  }

  try {
    const input: CreateSubscriptionInput = {
      operatorId: Number(body.operatorId),
      email: body.email as string,
      dayOfMonth: body.dayOfMonth !== undefined ? Number(body.dayOfMonth) : undefined,
      slaTargetPercent:
        body.slaTargetPercent !== undefined ? Number(body.slaTargetPercent) : undefined,
    };
    const subscription = await createSubscription(input);
    return NextResponse.json({ success: true, data: { subscription } }, { status: 201 });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { success: false, error: 'A subscription for this operator and email already exists' },
        { status: 409 },
      );
    }
    if (error?.code === '23503') {
      return NextResponse.json(
        { success: false, error: `Operator ${String(body.operatorId)} not found` },
        { status: 404 },
      );
    }
    if (error?.code === '42P01') {
      return NextResponse.json(
        {
          success: false,
          error: 'Operator reports unavailable — migration 167 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }
    logger.error('[OperatorReports] Failed to create subscription', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to create report subscription' },
      { status: 500 },
    );
  }
}
