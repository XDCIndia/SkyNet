import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  badRequestResponse,
  serverErrorResponse,
  hasPermission,
  isDashboardReadRequest,
} from '@/lib/auth';
import { EventAnnotationSchema, EventAnnotationTypeSchema } from '@/lib/validation';

export const dynamic = 'force-dynamic';

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

const TABLE_MISSING_HINT =
  'event_annotations table missing — run migration 152';

/**
 * GET /api/v1/annotations
 * List event annotations (change markers) for chart overlays (issue #693).
 * Optional filters: network, type, from, to (ISO timestamps), limit
 * (default 200, max 1000). Read-only for the dashboard and any valid API key.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const conditions: string[] = [];
    const params: unknown[] = [];

    const network = searchParams.get('network');
    if (network) {
      params.push(network);
      conditions.push(`network = $${params.length}`);
    }

    const typeParam = searchParams.get('type');
    if (typeParam) {
      const parsedType = EventAnnotationTypeSchema.safeParse(typeParam);
      if (!parsedType.success) {
        return badRequestResponse(`Invalid annotation type: ${typeParam}`);
      }
      params.push(parsedType.data);
      conditions.push(`annotation_type = $${params.length}`);
    }

    const from = searchParams.get('from');
    if (from) {
      const fromDate = new Date(from);
      if (Number.isNaN(fromDate.getTime())) {
        return badRequestResponse('Invalid from timestamp');
      }
      params.push(fromDate.toISOString());
      conditions.push(`occurred_at >= $${params.length}`);
    }

    const to = searchParams.get('to');
    if (to) {
      const toDate = new Date(to);
      if (Number.isNaN(toDate.getTime())) {
        return badRequestResponse('Invalid to timestamp');
      }
      params.push(toDate.toISOString());
      conditions.push(`occurred_at <= $${params.length}`);
    }

    const limitRaw = Number(searchParams.get('limit') ?? '200');
    const limit =
      Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 200;

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await query(
      `SELECT id, network, annotation_type, title, description, occurred_at,
              source, metadata, created_by, created_at
       FROM skynet.event_annotations
       ${where}
       ORDER BY occurred_at ASC
       LIMIT ${limit}`,
      params
    );

    return NextResponse.json({ success: true, data: result.rows });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: TABLE_MISSING_HINT },
        { status: 503 }
      );
    }
    console.error('List annotations error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * POST /api/v1/annotations
 * Add an event annotation. Admin permission required.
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

    const parsed = EventAnnotationSchema.safeParse(body);
    if (!parsed.success) {
      return badRequestResponse(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const data = parsed.data;

    const result = await query(
      `INSERT INTO skynet.event_annotations
         (network, annotation_type, title, description, occurred_at, source, metadata, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, network, annotation_type, title, description, occurred_at,
                 source, metadata, created_by, created_at`,
      [
        data.network,
        data.type,
        data.title,
        data.description ?? null,
        data.occurredAt.toISOString(),
        data.source,
        JSON.stringify(data.metadata),
        data.createdBy ?? null,
      ]
    );

    return NextResponse.json({ success: true, data: result.rows[0] }, { status: 201 });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: TABLE_MISSING_HINT },
        { status: 503 }
      );
    }
    console.error('Create annotation error:', error?.message);
    return serverErrorResponse();
  }
}
