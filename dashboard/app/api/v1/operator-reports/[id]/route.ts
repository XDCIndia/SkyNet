/**
 * Operator Report Subscription (single) — Issue #740
 *
 * GET    /api/v1/operator-reports/[id] — subscription plus its recent
 *                                        generated reports (status/attempts).
 * PATCH  /api/v1/operator-reports/[id] — update email, dayOfMonth,
 *                                        slaTargetPercent or enabled.
 * DELETE /api/v1/operator-reports/[id] — remove the subscription (reports
 *                                        cascade).
 *
 * All methods require a valid API key (subscriptions carry operator emails).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  deleteSubscription,
  getSubscription,
  listReports,
  updateSubscription,
  validateSubscriptionInput,
  type UpdateSubscriptionInput,
} from '@/lib/operator-reports';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

  const id = parseId((await context.params).id);
  if (id == null) {
    return NextResponse.json({ success: false, error: 'Invalid subscription id' }, { status: 400 });
  }

  try {
    const subscription = await getSubscription(id);
    if (!subscription) {
      return NextResponse.json(
        { success: false, error: 'Subscription not found' },
        { status: 404 },
      );
    }
    const reports = await listReports(id);
    return NextResponse.json({
      success: true,
      data: { subscription, reports },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[OperatorReports] Failed to load subscription', {
      subscriptionId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to load report subscription' },
      { status: 500 },
    );
  }
}

export async function PATCH(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = parseId((await context.params).id);
  if (id == null) {
    return NextResponse.json({ success: false, error: 'Invalid subscription id' }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const validationError = validateSubscriptionInput({
    email: body.email,
    dayOfMonth: body.dayOfMonth,
    slaTargetPercent: body.slaTargetPercent,
  });
  if (validationError) {
    return NextResponse.json({ success: false, error: validationError }, { status: 400 });
  }
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return NextResponse.json(
      { success: false, error: 'enabled must be a boolean' },
      { status: 400 },
    );
  }

  try {
    const patch: UpdateSubscriptionInput = {};
    if (body.email !== undefined) patch.email = body.email as string;
    if (body.dayOfMonth !== undefined) patch.dayOfMonth = Number(body.dayOfMonth);
    if (body.slaTargetPercent !== undefined) patch.slaTargetPercent = Number(body.slaTargetPercent);
    if (body.enabled !== undefined) patch.enabled = body.enabled as boolean;

    const subscription = await updateSubscription(id, patch);
    if (!subscription) {
      return NextResponse.json(
        { success: false, error: 'Subscription not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ success: true, data: { subscription } });
  } catch (error: any) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { success: false, error: 'A subscription for this operator and email already exists' },
        { status: 409 },
      );
    }
    logger.error('[OperatorReports] Failed to update subscription', {
      subscriptionId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to update report subscription' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = parseId((await context.params).id);
  if (id == null) {
    return NextResponse.json({ success: false, error: 'Invalid subscription id' }, { status: 400 });
  }

  try {
    const deleted = await deleteSubscription(id);
    if (!deleted) {
      return NextResponse.json(
        { success: false, error: 'Subscription not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ success: true, data: { deleted: true, id } });
  } catch (error) {
    logger.error('[OperatorReports] Failed to delete subscription', {
      subscriptionId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to delete report subscription' },
      { status: 500 },
    );
  }
}
