/**
 * POST /api/v2/admin/broadcasts/:id/resend — resend failed deliveries (#499).
 *
 * Re-attempts every 'failed' delivery row for the broadcast immediately
 * (ignores the backoff window — the admin asked explicitly). Admin-gated
 * like the other broadcast mutations and audit-logged as broadcast.resend;
 * the blast content itself was already signed at creation time.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  badRequestResponse,
  notFoundResponse,
  serverErrorResponse,
  hasPermission,
} from '@/lib/auth';
import { resendFailedDeliveries } from '@/lib/blast';
import { auditLog, extractRequestMeta } from '@/services/audit-log';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const id = Number.parseInt((await params).id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return badRequestResponse('Broadcast id must be a positive integer');
    }

    const summary = await resendFailedDeliveries(id);

    const meta = extractRequestMeta(request);
    await auditLog({
      actor: meta.actor,
      action: 'broadcast.resend',
      targetType: 'broadcast',
      targetId: String(id),
      metadata: {
        retried: summary.deliveries,
        sent: summary.sent,
        failed: summary.failed,
        silenced: summary.silenced,
      },
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json({ success: true, data: summary });
  } catch (error: any) {
    if (error?.message?.startsWith('Broadcast') && error?.message?.endsWith('not found')) {
      return notFoundResponse('Broadcast');
    }
    if (error?.code === '42P01' || error?.message?.includes('does not exist')) {
      return NextResponse.json(
        { success: false, error: 'broadcast tables missing — run migrations 118 and 209' },
        { status: 503 }
      );
    }
    logger.error('[Blast] resend failed error', {
      message: error?.message ?? String(error),
      code: error?.code,
    });
    return serverErrorResponse();
  }
}
