/**
 * Manual operator report trigger — Issue #740
 *
 * POST /api/v1/operator-reports/[id]/run — generate the current monthly
 * period's report for the subscription when absent (idempotent) and deliver
 * it by email unless already sent. Intended for on-demand retries and for
 * verifying a subscription's SMTP delivery without waiting for the schedule.
 *
 * Requires a valid API key.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { generateAndDeliverNow } from '@/lib/operator-reports';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ success: false, error: 'Invalid subscription id' }, { status: 400 });
  }

  try {
    const outcome = await generateAndDeliverNow(id);
    if (!outcome) {
      return NextResponse.json(
        { success: false, error: 'Subscription not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({
      success: true,
      data: { report: outcome.report, delivered: outcome.delivered },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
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
    logger.error('[OperatorReports] Manual run failed', {
      subscriptionId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { success: false, error: 'Failed to run operator report' },
      { status: 500 },
    );
  }
}
