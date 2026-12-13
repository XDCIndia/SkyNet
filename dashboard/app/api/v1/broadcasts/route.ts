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
import {
  BroadcastPayloadSchema,
  escapeHtml,
  type Broadcast,
} from '@/lib/broadcasts';
import { sendAlertNotification } from '@/lib/notifications';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

function tableMissingResponse(): NextResponse {
  return NextResponse.json(
    { success: false, error: 'broadcasts table missing — run migration 118' },
    { status: 503 }
  );
}

/**
 * Critical broadcasts are also pushed to the foundation's Telegram/email
 * channels (existing notification drivers, #499). Fire-and-forget: a broken
 * channel must never fail the broadcast create, and drivers already return
 * per-channel results instead of throwing.
 */
async function notifyCriticalBroadcast(broadcast: Broadcast): Promise<void> {
  const emoji = '🚨';
  const message = [
    `${emoji} <b>XDC SkyNet Network Broadcast</b>`,
    '',
    `<b>${escapeHtml(broadcast.title)}</b>`,
    '',
    escapeHtml(broadcast.body),
    broadcast.link ? `<a href="${escapeHtml(broadcast.link)}">Details</a>` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const alert = {
    id: broadcast.id,
    type: 'network_broadcast',
    severity: 'critical' as const,
    title: broadcast.title,
    description: message,
    detectedAt: new Date(broadcast.created_at),
  };

  const results = await Promise.allSettled([
    sendAlertNotification('telegram', alert),
    sendAlertNotification('email', alert),
  ]);
  for (const r of results) {
    if (r.status === 'rejected') {
      logger.warn(`broadcast ${broadcast.id} channel delivery failed: ${r.reason}`);
    }
  }
}

/**
 * POST /api/v1/broadcasts
 * Create a network-wide broadcast (#499). Admin permission required.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequestResponse('Invalid JSON body');
    }

    const parsed = BroadcastPayloadSchema.safeParse(body);
    if (!parsed.success) {
      return badRequestResponse(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const data = parsed.data;

    if (data.endsAt && data.startsAt && data.endsAt <= data.startsAt) {
      return badRequestResponse('endsAt must be after startsAt');
    }

    const result = await query(
      `INSERT INTO skynet.broadcasts
         (title, body, severity, link, starts_at, ends_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, title, body, severity, link, starts_at, ends_at, created_by, created_at`,
      [
        data.title,
        data.body,
        data.severity,
        data.link ?? null,
        data.startsAt ?? new Date(),
        data.endsAt ?? null,
        auth.nodeId ?? 'admin',
      ]
    );

    const broadcast = result.rows[0] as Broadcast;

    if (broadcast.severity === 'critical') {
      // Do not await inline delivery failures into the response path.
      void notifyCriticalBroadcast(broadcast).catch((err) =>
        logger.warn(`broadcast ${broadcast.id} notify error: ${err}`)
      );
    }

    return NextResponse.json({ success: true, data: broadcast }, { status: 201 });
  } catch (error: any) {
    if (tableMissing(error)) {
      return tableMissingResponse();
    }
    console.error('Create broadcast error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * DELETE /api/v1/broadcasts?id=<id>
 * Remove a broadcast (e.g. published in error). Admin permission required.
 */
export async function DELETE(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const idParam = new URL(request.url).searchParams.get('id');
    const id = idParam ? Number.parseInt(idParam, 10) : NaN;
    if (!Number.isInteger(id) || id <= 0) {
      return badRequestResponse('Query param "id" must be a positive integer');
    }

    const result = await query(
      `DELETE FROM skynet.broadcasts WHERE id = $1 RETURNING id`,
      [id]
    );

    if (result.rowCount === 0) {
      return notFoundResponse('Broadcast');
    }

    return NextResponse.json({ success: true, data: { id } });
  } catch (error: any) {
    if (tableMissing(error)) {
      return tableMissingResponse();
    }
    console.error('Delete broadcast error:', error?.message);
    return serverErrorResponse();
  }
}
