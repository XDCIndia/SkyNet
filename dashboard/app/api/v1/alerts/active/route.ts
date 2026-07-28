import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query, queryOne } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

// Zod schemas for request validation (#164)
const ActiveAlertsQuerySchema = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved', 'all']).default('active'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  nodeId: z.string().uuid().optional(),
});

const AlertActionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  action: z.enum(['acknowledge', 'resolve']),
});

/**
 * GET /api/v1/alerts/active
 * Get active (non-resolved) alerts with optional filters
 * Used by the dashboard bell icon and alerts page
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const queryParsed = ActiveAlertsQuerySchema.safeParse({
    status: searchParams.get('status') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    nodeId: searchParams.get('nodeId') ?? undefined,
  });

  if (!queryParsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid query parameters', details: queryParsed.error.errors },
      { status: 400 }
    );
  }

  const { status, limit, nodeId } = queryParsed.data;

  try {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (status !== 'all') {
      values.push(status);
      conditions.push(`a.status = $${values.length}`);
    }

    if (nodeId) {
      values.push(nodeId);
      conditions.push(`a.node_id = $${values.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Bind limit as a numbered parameter so it never enters the SQL text (#356).
    const dataValues = [...values, limit];

    const result = await query(`
      SELECT
        a.*,
        ar.name as rule_name,
        ar.condition_type as rule_type
      FROM skynet.alerts a
      LEFT JOIN skynet.alert_rules ar ON a.rule_id::text = ar.id::text
      ${where}
      ORDER BY a.triggered_at DESC
      LIMIT $${dataValues.length}
    `, dataValues);

    // Count active alerts
    const countResult = await queryOne<{ total: string }>(`
      SELECT COUNT(*) as total FROM skynet.alerts WHERE status = 'active'
    `);

    return NextResponse.json({
      success: true,
      data: result.rows,
      meta: {
        activeCount: parseInt(countResult?.total ?? '0', 10),
        returned: result.rows.length,
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Active alerts fetch error:', error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/v1/alerts/active
 * Acknowledge or resolve an alert
 * Body: { id: number | string, action: 'acknowledge' | 'resolve' }
 */
export async function PATCH(request: NextRequest) {
  // #520: acknowledge/resolve mutates alert state — require a master API key.
  // Previously unauthenticated: anyone could mass-resolve alerts and blind ops.
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  if (!auth.permissions?.includes('*')) {
    return forbiddenResponse('Alert management requires an operator API key');
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const bodyParsed = AlertActionSchema.safeParse(rawBody);
  if (!bodyParsed.success) {
    return NextResponse.json(
      { success: false, error: 'Validation failed', details: bodyParsed.error.errors },
      { status: 400 }
    );
  }

  const { id, action } = bodyParsed.data;
  const meta = extractRequestMeta(request, auth);

  try {
    let result;
    if (action === 'acknowledge') {
      // #812: stamp who acknowledged it — acknowledged_by was previously
      // never populated, so there was no way to tell who silenced an alert.
      result = await query(
        `UPDATE skynet.alerts
         SET status = 'acknowledged', acknowledged_at = NOW(), acknowledged_by = $2
         WHERE id = $1 AND status = 'active'
         RETURNING *`,
        [id, meta.actor]
      );
    } else {
      result = await query(
        `UPDATE skynet.alerts
         SET status = 'resolved', resolved_at = NOW()
         WHERE id = $1 AND status != 'resolved'
         RETURNING *`,
        [id]
      );
    }

    if (result.rows.length === 0) {
      return NextResponse.json({ success: false, error: 'Alert not found or already in target state' }, { status: 404 });
    }

    const alert = result.rows[0];

    // #812: audit trail for a privileged mutation. auditLog() swallows its
    // own errors (logged loudly via logger.error inside the service), so a
    // broken audit write can never fail an acknowledge/resolve that already
    // committed.
    await auditLog({
      actor: meta.actor,
      action: action === 'acknowledge' ? 'alert.acknowledge' : 'alert.resolve',
      targetType: 'alert',
      targetId: String(id),
      targetName: alert.title ?? undefined,
      metadata: { severity: alert.severity, nodeId: alert.node_id ?? undefined },
      ipAddress: meta.ipAddress ?? undefined,
      userAgent: meta.userAgent ?? undefined,
    });

    return NextResponse.json({ success: true, data: alert });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Alert update error:', error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}
