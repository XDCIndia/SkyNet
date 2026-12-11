import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, hasPermission, requirePermission } from '@/lib/auth';
import { withErrorHandling, NotFoundError, ValidationError as ApiValidationError } from '@/lib/errors';
import { validateBody, AlertSchema, AlertNotifySchema } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { invalidateByTag, withCache, CACHE_TTLS, generateCacheKey } from '@/lib/cache';
import { z } from 'zod';
import { decodeCursor, buildPage, invalidCursorResponse } from '@/lib/pagination';

// Query params schema
const AlertQuerySchema = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  nodeId: z.string().uuid().optional(),
  limit: z.coerce.number().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

/**
 * GET /api/v1/alerts
 * List alerts/incidents with optional filters
 * REQUIRES AUTHENTICATION to prevent information disclosure
 */
async function getHandler(request: NextRequest) {
  // Security: Authenticate request to protect sensitive alert/incident data
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  
  // #202 — coerce null → undefined; zod .optional() rejects null
  const params = AlertQuerySchema.parse({
    status: searchParams.get('status') ?? undefined,
    severity: searchParams.get('severity') ?? undefined,
    nodeId: searchParams.get('nodeId') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    cursor: searchParams.get('cursor') ?? undefined,
  });

  // Legacy cursor = plain numeric id (pre-#1151): keep the old `id < n` semantics.
  const legacyId = params.cursor && /^\d{1,18}$/.test(params.cursor) ? params.cursor : null;
  const decoded = params.cursor && !legacyId ? decodeCursor(params.cursor) : null;
  if (params.cursor && !legacyId && !decoded) return invalidCursorResponse();

  const cacheKey = generateCacheKey('alerts', 'list', params);
  
  const data = await withCache(cacheKey, async () => {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (params.status) {
      conditions.push(`i.status = $${paramIndex++}`);
      values.push(params.status);
    }

    if (params.severity) {
      conditions.push(`i.severity = $${paramIndex++}`);
      values.push(params.severity);
    }

    if (params.nodeId) {
      conditions.push(`i.node_id = $${paramIndex++}`);
      values.push(params.nodeId);
    }

    if (legacyId) {
      conditions.push(`i.id < $${paramIndex++}::bigint`);
      values.push(legacyId);
    }

    if (decoded) {
      // Keyset on (detected_at, id) — matches ORDER BY below (#1151)
      conditions.push(`(i.detected_at, i.id) < ($${paramIndex++}::timestamptz, $${paramIndex++}::bigint)`);
      values.push(decoded.sortKey, decoded.id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const incidents = await queryAll(`
      SELECT i.*, i.detected_at::text AS cursor_key, n.name as node_name
      FROM skynet.incidents i
      LEFT JOIN skynet.nodes n ON i.node_id = n.id
      ${whereClause}
      ORDER BY i.detected_at DESC, i.id DESC
      LIMIT $${paramIndex}
    `, [...values, params.limit + 1]);

    const page = buildPage(incidents, params.limit, (r: any) => ({ sortKey: r.cursor_key, id: r.id }));
    const data = page.items.map(({ cursor_key: _k, ...row }: any) => row);

    return { incidents: data, hasMore: page.hasMore, nextCursor: page.nextCursor };
  }, CACHE_TTLS.incidents);

  return NextResponse.json({
    success: true,
    data: data.incidents,
    next_cursor: data.nextCursor,
    meta: {
      hasMore: data.hasMore,
      cursor: data.nextCursor,
    },
  });
}

/**
 * POST /api/v1/alerts
 * Create a new alert/incident
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await validateBody(request, AlertSchema);
  const { nodeId, type, severity, title, description, suggestedFix } = body;

  const result = await queryAll(
    `INSERT INTO skynet.incidents 
     (node_id, type, severity, title, description, suggested_fix, auto_detected)
     VALUES ($1, $2, $3, $4, $5, $6, false)
     RETURNING *`,
    [nodeId || null, type, severity, title, description || null, suggestedFix || null]
  );

  logger.info('Alert created', { alertId: result[0]?.id, type, severity });
  await invalidateByTag('incidents');

  return NextResponse.json({
    success: true,
    data: result[0],
  }, { status: 201 });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
