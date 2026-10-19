import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  FRONTEND_MONITOR_COLUMNS,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  DEFAULT_INTERVAL_SECONDS,
  alertRuleType,
  type FrontendMonitorRow,
  type IntegrityAspect,
} from '@/lib/frontend-integrity';
import { z } from 'zod';

/**
 * Issue #761: Ecosystem frontend integrity monitoring (DNS/SSL/content-hash).
 *
 * GET    /api/security/frontend-integrity          — list watched properties with
 *                                                    per-aspect status (dashboard
 *                                                    read; public watchlist data,
 *                                                    same posture as the other
 *                                                    dashboard GET routes).
 * POST   /api/security/frontend-integrity          — add a property (auth required).
 * PATCH  /api/security/frontend-integrity          — update interval/toggles/active
 *                                                    flag, or reset a baseline to
 *                                                    acknowledge a legitimate change
 *                                                    (auth required).
 * DELETE /api/security/frontend-integrity?id=<id>  — remove a property (auth required).
 *
 * Baselines are probed and refreshed by the FrontendIntegrityMonitor
 * background job (lib/frontend-integrity.ts); this route never probes
 * endpoints itself.
 */

const URL_RE = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?(\/[a-z0-9\-._~%!$&'()*+,;=:@/]*)?$/i;

const MonitorCreateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  url: z
    .string()
    .trim()
    .max(2048)
    .regex(URL_RE, 'url must be an https:// URL for an ecosystem property'),
  check_dns: z.boolean().default(true),
  check_tls: z.boolean().default(true),
  check_content: z.boolean().default(true),
  interval_seconds: z
    .number()
    .int()
    .min(MIN_INTERVAL_SECONDS)
    .max(MAX_INTERVAL_SECONDS)
    .default(DEFAULT_INTERVAL_SECONDS),
});

const MonitorPatchSchema = z
  .object({
    id: z.number().int().positive(),
    interval_seconds: z.number().int().min(MIN_INTERVAL_SECONDS).max(MAX_INTERVAL_SECONDS).optional(),
    check_dns: z.boolean().optional(),
    check_tls: z.boolean().optional(),
    check_content: z.boolean().optional(),
    is_active: z.boolean().optional(),
    // Acknowledge a change: drop the stored baseline so the next cycle
    // re-establishes it from the current value and open drift alerts resolve.
    reset_baseline: z.enum(['dns', 'tls', 'content', 'all']).optional(),
  })
  .refine(
    (v) =>
      v.interval_seconds !== undefined ||
      v.check_dns !== undefined ||
      v.check_tls !== undefined ||
      v.check_content !== undefined ||
      v.is_active !== undefined ||
      v.reset_baseline !== undefined,
    { message: 'at least one field to update is required' }
  );

type AspectStatus = 'disabled' | 'pending' | 'ok' | 'changed' | 'error';

function withStatus(
  row: FrontendMonitorRow,
  driftedAspects: Set<IntegrityAspect>,
  now: Date
) {
  const aspect = (
    enabled: boolean,
    baseline: unknown,
    name: IntegrityAspect
  ): AspectStatus => {
    if (!enabled) return 'disabled';
    if (baseline === null || baseline === undefined) return 'pending';
    if (driftedAspects.has(name)) return 'changed';
    return 'ok';
  };

  const lastChecked = row.last_checked_at ? new Date(row.last_checked_at) : null;
  const overdueSeconds = lastChecked
    ? Math.max(0, Math.floor((now.getTime() - lastChecked.getTime()) / 1000)) -
      row.interval_seconds
    : null;

  return {
    ...row,
    dns_status: aspect(row.check_dns, row.dns_records, 'dns'),
    tls_status: aspect(row.check_tls, row.tls_fingerprint, 'tls'),
    content_status: aspect(row.check_content, row.content_hash, 'content'),
    // True when the monitor's own interval elapsed without a refresh — the
    // background job may be down.
    overdue: overdueSeconds !== null && overdueSeconds > 0,
    errored: row.consecutive_failures > 0,
  };
}

/**
 * Active drift alerts per monitor URL, keyed by aspect. Alerts carry
 * node_name = monitor.url (see lib/frontend-integrity.ts).
 */
async function loadDriftedAspects(): Promise<Map<string, Set<IntegrityAspect>>> {
  const result = await query(
    `SELECT node_name, rule_type
       FROM skynet.alerts
      WHERE status = 'active'
        AND rule_type IN ('frontend_dns_change', 'frontend_tls_change', 'frontend_content_change')`
  );
  const map = new Map<string, Set<IntegrityAspect>>();
  const aspects: IntegrityAspect[] = ['dns', 'tls', 'content'];
  for (const row of result.rows as Array<{ node_name: string; rule_type: string }>) {
    const aspect = aspects.find((a) => alertRuleType(a) === row.rule_type);
    if (!aspect || !row.node_name) continue;
    if (!map.has(row.node_name)) map.set(row.node_name, new Set());
    map.get(row.node_name)!.add(aspect);
  }
  return map;
}

/**
 * GET /api/security/frontend-integrity
 * List all watched properties with per-aspect integrity status.
 */
async function getHandler(request: NextRequest) {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
  }

  const now = new Date();
  const [monitors, drifted] = await Promise.all([
    query(
      `SELECT ${FRONTEND_MONITOR_COLUMNS}
         FROM skynet.frontend_integrity_monitors
        ORDER BY name`
    ),
    loadDriftedAspects().catch(() => new Map<string, Set<IntegrityAspect>>()), // alerts table may lag behind on older databases
  ]);

  return NextResponse.json({
    success: true,
    data: (monitors.rows as FrontendMonitorRow[]).map((r) =>
      withStatus(r, drifted.get(r.url) ?? new Set(), now)
    ),
    generated_at: now.toISOString(),
  });
}

/**
 * POST /api/security/frontend-integrity
 * Add a property to the watchlist. Duplicate URL returns the existing row
 * with 200 instead of erroring. Aspects show 'pending' until the next
 * FrontendIntegrityMonitor cycle establishes their baselines.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, MonitorCreateSchema);

  const result = await query(
    `INSERT INTO skynet.frontend_integrity_monitors
       (name, url, check_dns, check_tls, check_content, interval_seconds)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (lower(url))
     DO UPDATE SET updated_at = skynet.frontend_integrity_monitors.updated_at
     RETURNING ${FRONTEND_MONITOR_COLUMNS}, (xmax = 0) AS created`,
    [
      validated.name,
      validated.url,
      validated.check_dns,
      validated.check_tls,
      validated.check_content,
      validated.interval_seconds,
    ]
  );

  const row = result.rows[0];
  const created = row?.created !== false;
  if (row) delete row.created;

  return NextResponse.json(
    {
      success: true,
      data: row ? withStatus(row, new Set(), new Date()) : null,
      deduplicated: !created,
    },
    { status: created ? 201 : 200 }
  );
}

/**
 * PATCH /api/security/frontend-integrity
 * Update a monitor's interval/toggles/active flag, and/or reset a baseline.
 * Resetting a baseline acknowledges a legitimate change: the stored value is
 * dropped (next cycle re-baselines from the current value) and open drift
 * alerts for that aspect are resolved.
 */
async function patchHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, MonitorPatchSchema);
  const { id, reset_baseline, ...fields } = validated;

  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (clause: string, value: unknown) => {
    params.push(value);
    sets.push(clause.replace('?', `$${params.length}`));
  };

  if (fields.interval_seconds !== undefined) push('interval_seconds = ?', fields.interval_seconds);
  if (fields.check_dns !== undefined) push('check_dns = ?', fields.check_dns);
  if (fields.check_tls !== undefined) push('check_tls = ?', fields.check_tls);
  if (fields.check_content !== undefined) push('check_content = ?', fields.check_content);
  if (fields.is_active !== undefined) push('is_active = ?', fields.is_active);

  const resetAspects: IntegrityAspect[] =
    reset_baseline === 'all'
      ? ['dns', 'tls', 'content']
      : reset_baseline
        ? [reset_baseline]
        : [];
  if (resetAspects.includes('dns')) sets.push('dns_records = NULL');
  if (resetAspects.includes('tls')) sets.push('tls_fingerprint = NULL');
  if (resetAspects.includes('content')) sets.push('content_hash = NULL');

  params.push(id);
  const result = await query(
    `UPDATE skynet.frontend_integrity_monitors
        SET ${sets.join(', ')}, updated_at = NOW()
      WHERE id = $${params.length}
      RETURNING ${FRONTEND_MONITOR_COLUMNS}`,
    params
  );

  if (result.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Monitor not found' }, { status: 404 });
  }

  // Acknowledged change — close the open drift alerts for the reset aspects.
  if (resetAspects.length > 0) {
    const ruleTypes = resetAspects.map((a) => alertRuleType(a));
    await query(
      `UPDATE skynet.alerts
          SET status = 'resolved', resolved_at = NOW()
        WHERE node_name = $1 AND rule_type = ANY($2) AND status = 'active'`,
      [result.rows[0].url, ruleTypes]
    ).catch(() => {}); // alerts table may lag behind on older databases
  }

  return NextResponse.json({
    success: true,
    data: withStatus(result.rows[0] as FrontendMonitorRow, new Set(), new Date()),
  });
}

/**
 * DELETE /api/security/frontend-integrity?id=<id>
 * Remove a property from the watchlist. Alerts already fired by it are kept
 * (history).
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
    'DELETE FROM skynet.frontend_integrity_monitors WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Monitor not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, message: 'Monitor deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PATCH = withErrorHandling(patchHandler);
export const DELETE = withErrorHandling(deleteHandler);
