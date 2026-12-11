/**
 * GET /api/v1/alerts/webhooks/deliveries
 *
 * Webhook delivery log (#727) — every row is one durable webhook delivery
 * from skynet.webhook_deliveries (migration 141): status, attempts, backoff
 * schedule, last response/error. Requires authentication: rows expose alert
 * delivery targets, same sensitivity posture as /alerts/channels (#180).
 *
 * Query params: status (pending|delivered|failed), channelId (uuid),
 *               limit (1–100, default 50), offset (default 0)
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { query } from '@/lib/db';

const DeliveriesQuerySchema = z.object({
  status: z.enum(['pending', 'delivered', 'failed']).optional(),
  channelId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** URLs reveal where alerts are routed — reduce to the host for the log view. */
function urlHost(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return '••••';
  }
}

async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const params = DeliveriesQuerySchema.parse({
    status: searchParams.get('status') || undefined,
    channelId: searchParams.get('channelId') || undefined,
    limit: searchParams.get('limit') || undefined,
    offset: searchParams.get('offset') || undefined,
  });

  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.status) {
    conditions.push(`d.status = $${paramIndex++}`);
    values.push(params.status);
  }
  if (params.channelId) {
    conditions.push(`d.channel_id = $${paramIndex++}`);
    values.push(params.channelId);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [rows, count] = await Promise.all([
    query(
      `SELECT
         d.id,
         d.channel_id as "channelId",
         c.name as "channelName",
         d.url,
         d.payload,
         d.signature IS NOT NULL as "signed",
         d.status,
         d.attempts,
         d.max_attempts as "maxAttempts",
         d.next_attempt_at as "nextAttemptAt",
         d.last_attempt_at as "lastAttemptAt",
         d.response_status as "responseStatus",
         d.error,
         d.duration_ms as "durationMs",
         d.created_at as "createdAt",
         d.delivered_at as "deliveredAt"
       FROM skynet.webhook_deliveries d
       LEFT JOIN skynet.alert_channels c ON c.id = d.channel_id
       ${whereClause}
       ORDER BY d.created_at DESC
       LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...values, params.limit, params.offset]
    ),
    query(
      `SELECT COUNT(*)::int as total FROM skynet.webhook_deliveries d ${whereClause}`,
      values
    ),
  ]);

  const deliveries = rows.rows.map((row: any) => {
    const { url, ...rest } = row;
    return {
      ...rest,
      urlHost: urlHost(url),
      // The body is operator data (alert payloads) but can be large in the
      // aggregate — parse for the UI, tolerate non-JSON.
      payload: safeParse(row.payload),
    };
  });

  return NextResponse.json({
    success: true,
    data: deliveries,
    meta: {
      total: count.rows[0]?.total ?? 0,
      limit: params.limit,
      offset: params.offset,
    },
  });
}

function safeParse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export const GET = withErrorHandling(getHandler);
