/**
 * GET /api/v2/admin/broadcasts/:id/deliveries — per-node delivery status
 * for one blast broadcast (#499). Powers the delivery dashboard: every
 * (node, channel) row with sent/failed/acked, attempts and last_error.
 */

import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  badRequestResponse,
  notFoundResponse,
  serverErrorResponse,
  hasPermission,
} from '@/lib/auth';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(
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

    const broadcastResult = await query(
      `SELECT id, title, body, severity, link, starts_at, ends_at, created_at, sent_at
         FROM skynet.broadcasts WHERE id = $1`,
      [id]
    );
    if (broadcastResult.rows.length === 0) {
      return notFoundResponse('Broadcast');
    }

    const deliveriesResult = await query(
      `SELECT d.id, d.node_id, n.name AS node_name, d.channel_type, d.status,
              d.attempts, d.last_error, d.created_at, d.updated_at
         FROM skynet.broadcast_deliveries d
         LEFT JOIN skynet.nodes n ON n.id = d.node_id
        WHERE d.broadcast_id = $1
        ORDER BY d.status, n.name NULLS LAST, d.channel_type`,
      [id]
    );

    return NextResponse.json({
      success: true,
      data: {
        broadcast: broadcastResult.rows[0],
        deliveries: deliveriesResult.rows,
      },
    });
  } catch (error: any) {
    if (error?.code === '42P01' || error?.message?.includes('does not exist')) {
      return NextResponse.json(
        { success: false, error: 'broadcast tables missing — run migrations 118 and 209' },
        { status: 503 }
      );
    }
    logger.error('[Blast] list deliveries error', {
      message: error?.message ?? String(error),
      code: error?.code,
    });
    return serverErrorResponse();
  }
}
