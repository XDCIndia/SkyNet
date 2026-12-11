/**
 * GET /api/v2/audit — Issue #49
 * Paginated audit log with optional filters.
 *
 * Query params:
 *   actor, action, targetType, targetId, from, to, limit, offset
 */
import { NextRequest, NextResponse } from 'next/server';
import { getAuditLog, AuditLogFilter } from '@/services/audit-log';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';

// Auth required (#511): the audit log is internal operator data.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const p = req.nextUrl.searchParams;

  const filter: AuditLogFilter = {
    actor: p.get('actor') ?? undefined,
    action: p.get('action') ?? undefined,
    targetType: p.get('targetType') ?? undefined,
    targetId: p.get('targetId') ?? undefined,
    from: p.get('from') ? new Date(p.get('from')!) : undefined,
    to: p.get('to') ? new Date(p.get('to')!) : undefined,
    limit: p.get('limit') ? Number(p.get('limit')) : 50,
    offset: p.get('offset') ? Number(p.get('offset')) : 0,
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
