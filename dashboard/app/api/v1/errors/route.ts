import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { decodeCursor, invalidCursorResponse } from '@/lib/pagination';
import { checkRateLimit, getClientIP } from '@/lib/rate-limiter';
import {
  ingestErrorEvent,
  listErrorGroups,
  MAX_EVENTS_PER_BATCH,
  MAX_MESSAGE_CHARS,
  MAX_STACK_CHARS,
  MAX_URL_CHARS,
  type ErrorEventInput,
} from '@/lib/error-inbox';

/**
 * Issue #692: Errors inbox — fingerprinted grouping.
 *
 * GET  /api/v1/errors?status=open|resolved|ignored|all&level=…&limit=…&offset=…
 *   List error groups (dashboard read; same public posture as the other
 *   dashboard GET routes). Groups never carry stacks — event detail lives on
 *   /api/v1/errors/{fingerprint}.
 *
 * POST /api/v1/errors
 *   Ingest one error event or a batch ({ events: [...] }). Public — the
 *   browser ErrorReporter beacon has no credentials — but strictly
 *   validated, batch-capped and rate-limited per client IP on the public
 *   tier. Fingerprinting + grouping happens in lib/error-inbox.ts; returns
 *   204 like the RUM beacon so callers stay fire-and-forget.
 */

const ErrorEventSchema = z.object({
  message: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
  stack: z.string().max(MAX_STACK_CHARS).nullish(),
  url: z.string().max(MAX_URL_CHARS).nullish(),
  level: z.enum(['fatal', 'error', 'warning', 'info']).optional(),
  source: z.string().trim().min(1).max(64).optional(),
  release: z.string().max(200).nullish(),
  environment: z.string().max(64).nullish(),
  context: z.record(z.unknown()).optional(),
  occurred_at: z.string().max(64).nullish(),
});

const IngestSchema = z.union([
  ErrorEventSchema,
  z.object({ events: z.array(ErrorEventSchema).min(1).max(MAX_EVENTS_PER_BATCH) }),
]);

const QuerySchema = z.object({
  status: z.enum(['open', 'resolved', 'ignored', 'all']).default('open'),
  level: z.enum(['fatal', 'error', 'warning', 'info']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  cursor: z.string().optional(),
});

async function getHandler(request: NextRequest) {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
  }

  const { searchParams } = new URL(request.url);
  const parsed = QuerySchema.safeParse({
    status: searchParams.get('status') ?? undefined,
    level: searchParams.get('level') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    offset: searchParams.get('offset') ?? undefined,
    cursor: searchParams.get('cursor') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid query parameters', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const { cursor, ...listOpts } = parsed.data;
  const decoded = cursor ? decodeCursor(cursor) : null;
  if (cursor && (!decoded || typeof decoded.sortKey !== 'string')) return invalidCursorResponse();

  const { groups, total, tableMissing, nextCursor } = await listErrorGroups({
    ...listOpts,
    after: decoded ? { sortKey: decoded.sortKey as string, id: decoded.id } : undefined,
  });

  return NextResponse.json({
    success: true,
    data: groups,
    total,
    next_cursor: nextCursor,
    // Surfaced so the dashboard can show a "migration pending" state instead
    // of a misleading empty inbox.
    table_missing: tableMissing,
    generated_at: new Date().toISOString(),
  });
}

async function postHandler(request: NextRequest) {
  // Public beacon endpoint — blunt abuse with the public per-IP tier.
  const rate = checkRateLimit(getClientIP(request), 'public');
  if (rate.limited) {
    return NextResponse.json(
      { success: false, error: 'Rate limit exceeded' },
      { status: 429, headers: rate.retryAfter ? { 'Retry-After': String(rate.retryAfter) } : undefined }
    );
  }

  const validated = await validateBody(request, IngestSchema);
  const events: ErrorEventInput[] =
    'events' in validated ? validated.events : [validated];

  const groupIds: number[] = [];
  for (const event of events) {
    const groupId = await ingestErrorEvent(event);
    if (groupId !== null) groupIds.push(groupId);
  }

  return NextResponse.json(
    { success: true, ingested: events.length, group_ids: groupIds },
    { status: 202 }
  );
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
