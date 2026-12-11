/**
 * POST /api/v2/admin/broadcasts — create + dispatch a blast broadcast (#499).
 * GET  /api/v2/admin/broadcasts — list broadcasts with delivery stats (#499).
 *
 * Unlike the banner-only POST /api/v1/broadcasts, this endpoint fans the
 * notice out to every registered operator's configured channels and tracks
 * per-node delivery in skynet.broadcast_deliveries (migration 210).
 *
 * Security: admin API key (as v1) PLUS an HMAC-SHA256 signature over the raw
 * request body in `x-skynet-blast-signature: sha256=<hex>` when
 * BLAST_SIGNING_SECRET is configured — a leaked admin key alone must not be
 * enough to blast every operator. Every dispatch is written to the audit log.
 */

import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  badRequestResponse,
  serverErrorResponse,
  hasPermission,
} from '@/lib/auth';
import { BroadcastPayloadSchema, type Broadcast } from '@/lib/broadcasts';
import {
  BLAST_SIGNATURE_HEADER,
  createBlastDeliveries,
  dispatchBroadcast,
  verifyBlastSignature,
} from '@/lib/blast';
import { auditLog, extractRequestMeta } from '@/services/audit-log';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

function tableMissing(error: any): boolean {
  return error?.code === '42P01' || error?.message?.includes('does not exist');
}

function tableMissingResponse(): NextResponse {
  return NextResponse.json(
    { success: false, error: 'broadcast tables missing — run migrations 118 and 209' },
    { status: 503 }
  );
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    // Read the raw body once: the HMAC is computed over the exact bytes.
    let rawBody: string;
    try {
      rawBody = await request.text();
    } catch {
      return badRequestResponse('Invalid request body');
    }

    const secret = process.env.BLAST_SIGNING_SECRET;
    if (secret) {
      const signature = request.headers.get(BLAST_SIGNATURE_HEADER);
      if (!verifyBlastSignature(secret, rawBody, signature)) {
        return unauthorizedResponse(
          `Invalid or missing blast signature (${BLAST_SIGNATURE_HEADER}: sha256=<hmac>)`
        );
      }
    } else {
      logger.warn('[Blast] BLAST_SIGNING_SECRET not set — accepting unsigned admin blast');
    }

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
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

    // Fan out: one delivery row per registered node × channel, then attempt.
    const deliveries = await createBlastDeliveries(broadcast.id);
    const delivery = await dispatchBroadcast(broadcast);

    const meta = extractRequestMeta(request);
    await auditLog({
      actor: meta.actor,
      action: 'broadcast.dispatch',
      targetType: 'broadcast',
      targetId: String(broadcast.id),
      targetName: broadcast.title,
      metadata: {
        severity: broadcast.severity,
        deliveriesCreated: deliveries,
        sent: delivery.sent,
        failed: delivery.failed,
        silenced: delivery.silenced,
      },
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json(
      { success: true, data: { broadcast, delivery } },
      { status: 201 }
    );
  } catch (error: any) {
    if (tableMissing(error)) {
      return tableMissingResponse();
    }
    logger.error('[Blast] create/dispatch broadcast error', {
      message: error?.message ?? String(error),
      code: error?.code,
    });
    return serverErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const result = await query(
      `SELECT b.id, b.title, b.body, b.severity, b.link, b.starts_at, b.ends_at,
              b.created_by, b.created_at, b.sent_at,
              COUNT(d.id) FILTER (WHERE d.status = 'pending') AS pending,
              COUNT(d.id) FILTER (WHERE d.status = 'sent')    AS sent,
              COUNT(d.id) FILTER (WHERE d.status = 'failed')  AS failed,
              COUNT(d.id) FILTER (WHERE d.status = 'acked')   AS acked
         FROM skynet.broadcasts b
         LEFT JOIN skynet.broadcast_deliveries d ON d.broadcast_id = b.id
        GROUP BY b.id
        ORDER BY b.created_at DESC
        LIMIT 50`
    );

    return NextResponse.json({ success: true, data: result.rows });
  } catch (error: any) {
    if (tableMissing(error)) {
      return tableMissingResponse();
    }
    logger.error('[Blast] list broadcasts error', {
      message: error?.message ?? String(error),
      code: error?.code,
    });
    return serverErrorResponse();
  }
}
