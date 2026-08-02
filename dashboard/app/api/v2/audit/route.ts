/**
 * GET /api/v2/audit — Issue #49
 * Paginated audit log with optional filters.
 *
 * Query params:
 *   actor, action, targetType, targetId, from, to, limit, offset
 *
 * #981: limit/offset used to be `Number(p.get(...))` with no bounds or
 * NaN check — a non-numeric value (e.g. ?limit=abc) reached
 * getAuditLog()'s `LIMIT $n OFFSET $n` bind as NaN, which fails Postgres's
 * parameter cast and crashes the handler with a 500; an unbounded numeric
 * value (e.g. ?limit=999999999) had no upper bound at all. Both are now
 * validated at the API boundary and rejected with a 400 before the query
 * ever runs.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuditLog, AuditLogFilter } from '@/services/audit-log';
import { authenticateRequest, unauthorizedResponse } from '@/lib/auth';

const AuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

// Auth required (#511): the audit log is internal operator data.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const p = req.nextUrl.searchParams;

  const parsedQuery = AuditQuerySchema.safeParse({
    limit: p.get('limit') ?? undefined,
    offset: p.get('offset') ?? undefined,
  });
  if (!parsedQuery.success) {
    return NextResponse.json(
      {
        error: 'Invalid query parameters',
        details: parsedQuery.error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
      },
      { status: 400 }
    );
  }

  const filter: AuditLogFilter = {
    actor: p.get('actor') ?? undefined,
    action: p.get('action') ?? undefined,
    targetType: p.get('targetType') ?? undefined,
    targetId: p.get('targetId') ?? undefined,
    from: p.get('from') ? new Date(p.get('from')!) : undefined,
    to: p.get('to') ? new Date(p.get('to')!) : undefined,
    limit: parsedQuery.data.limit ?? 50,
    offset: parsedQuery.data.offset ?? 0,
  };

  try {
    const result = await getAuditLog(filter);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
