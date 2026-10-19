import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  EXPIRY_MONITOR_COLUMNS,
  daysUntilExpiry,
  severityForDaysLeft,
  type ExpiryMonitorRow,
} from '@/lib/expiry-monitor';
import { z } from 'zod';

/**
 * Issue #725: SSL certificate & domain expiry monitors.
 *
 * GET    /api/security/expiry          — list monitors with live countdowns
 *                                        (dashboard read; public cert/domain
 *                                        data, same posture as the other
 *                                        dashboard GET routes).
 * POST   /api/security/expiry          — add a monitor (auth required).
 * DELETE /api/security/expiry?id=<id>  — remove a monitor (auth required).
 *
 * Rows are refreshed by the ExpiryMonitor background job
 * (lib/expiry-monitor.ts); this route never probes endpoints itself.
 */

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const MonitorCreateSchema = z.object({
  kind: z.enum(['tls', 'domain']),
  target: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HOSTNAME_RE, 'target must be a valid hostname or domain'),
  port: z.number().int().min(1).max(65535).default(443),
  label: z.string().trim().min(1).max(160).optional(),
  chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
  }).nullable().optional(),
});

function withCountdown(row: ExpiryMonitorRow, now: Date) {
  const daysLeft = row.expires_at ? daysUntilExpiry(row.expires_at, now) : null;
  return {
    ...row,
    days_left: daysLeft,
    // 'unknown' until the first successful probe; otherwise the severity
    // bucket of the current countdown ('ok' outside all thresholds).
    status:
      daysLeft === null
        ? 'unknown'
        : daysLeft < 0
          ? 'expired'
          : (severityForDaysLeft(daysLeft) ?? 'ok'),
  };
}

/**
 * GET /api/security/expiry
 * List all expiry monitors, soonest-expiring first, with computed countdowns.
 */
async function getHandler(request: NextRequest) {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
  }

  const now = new Date();
  const result = await query(
    `SELECT ${EXPIRY_MONITOR_COLUMNS}
       FROM skynet.expiry_monitors
      ORDER BY expires_at ASC NULLS LAST, kind, target`
  );

  return NextResponse.json({
    success: true,
    data: (result.rows as ExpiryMonitorRow[]).map((r) => withCountdown(r, now)),
    generated_at: now.toISOString(),
  });
}

/**
 * POST /api/security/expiry
 * Add a monitor. Duplicate (kind, target, port) returns the existing row with
 * 200 instead of erroring. The new monitor shows 'unknown' until the next
 * ExpiryMonitor cycle probes it.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, MonitorCreateSchema);
  const label =
    validated.label ??
    (validated.kind === 'tls'
      ? `${validated.target}:${validated.port}`
      : `${validated.target} domain`);

  const result = await query(
    `INSERT INTO skynet.expiry_monitors (kind, target, port, label, chain_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (kind, lower(target), port)
     DO UPDATE SET updated_at = skynet.expiry_monitors.updated_at
     RETURNING ${EXPIRY_MONITOR_COLUMNS}, (xmax = 0) AS created`,
    [validated.kind, validated.target, validated.port, label, validated.chain_id ?? null]
  );

  const row = result.rows[0];
  const created = row?.created !== false;
  if (row) delete row.created;

  return NextResponse.json(
    { success: true, data: row ? withCountdown(row, new Date()) : null, deduplicated: !created },
    { status: created ? 201 : 200 }
  );
}

/**
 * DELETE /api/security/expiry?id=<id>
 * Remove a monitor. Alerts already fired by it are kept (history).
 */
async function deleteHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  if (!id || !/^\d+$/.test(id)) {
    return NextResponse.json(
      { success: false, error: 'Numeric monitor ID is required' },
      { status: 400 }
    );
  }

  const result = await query(
    'DELETE FROM skynet.expiry_monitors WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Monitor not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: 'Monitor deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const DELETE = withErrorHandling(deleteHandler);
