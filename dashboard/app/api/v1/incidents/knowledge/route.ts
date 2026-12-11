/**
 * GET/POST/PATCH /api/v1/incidents/knowledge — incident knowledge base (#752).
 *
 * Operational memory distilled from resolved incidents
 * (skynet.incident_knowledge, migration 173), queryable by AI agents and
 * operators. All methods require auth — entries carry ops-sensitive root
 * causes and remediation detail (same bar as the incident timeline).
 *
 * GET   — search. Params: q? (full-text), type?, severity?, tag?,
 *         limit? (default 20, max 100).
 * POST  — add a manual (operator-curated) entry.
 *         Body: { incidentType, severity, title, summary, rootCause?,
 *                 resolution, tags?, nodeName? }.
 * PATCH — refine an entry's curatable fields.
 *         Body: { id, summary?, rootCause?, resolution?, tags? }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createKnowledgeEntry,
  searchKnowledge,
  updateKnowledgeEntry,
  MAX_SEARCH_LIMIT,
} from '@/lib/incident-knowledge-base';

const KnowledgeQuerySchema = z.object({
  q: z.string().min(1).max(500).optional(),
  type: z.string().min(1).max(50).optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  tag: z.string().min(1).max(50).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_SEARCH_LIMIT).default(20),
});

const KnowledgePostSchema = z.object({
  incidentType: z.string().min(1).max(50),
  severity: z.enum(['critical', 'warning', 'info']),
  title: z.string().min(1).max(500),
  summary: z.string().min(1).max(5000),
  rootCause: z.string().max(5000).nullable().optional(),
  resolution: z.string().min(1).max(5000),
  tags: z.array(z.string().max(50)).max(20).optional(),
  nodeName: z.string().max(100).nullable().optional(),
});

const KnowledgePatchSchema = z.object({
  id: z.coerce.number().int().positive(),
  summary: z.string().min(1).max(5000).optional(),
  rootCause: z.string().max(5000).nullable().optional(),
  resolution: z.string().min(1).max(5000).optional(),
  tags: z.array(z.string().max(50)).max(20).optional(),
});

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const parsed = KnowledgeQuerySchema.safeParse({
    q: searchParams.get('q') ?? undefined,
    type: searchParams.get('type') ?? undefined,
    severity: searchParams.get('severity') ?? undefined,
    tag: searchParams.get('tag') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid query parameters', details: parsed.error.errors },
      { status: 400 },
    );
  }

  try {
    const entries = await searchKnowledge(parsed.data);
    return NextResponse.json({ success: true, entries, count: entries.length });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error searching incident knowledge:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: z.infer<typeof KnowledgePostSchema>;
  try {
    const parsed = KnowledgePostSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.errors },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const entry = await createKnowledgeEntry(body);
    return NextResponse.json({ success: true, entry }, { status: 201 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error creating knowledge entry:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: z.infer<typeof KnowledgePatchSchema>;
  try {
    const parsed = KnowledgePatchSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.errors },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const { id, ...fields } = body;
  if (Object.values(fields).every((v) => v === undefined)) {
    return NextResponse.json(
      { success: false, error: 'No fields to update' },
      { status: 400 },
    );
  }

  try {
    const entry = await updateKnowledgeEntry(id, fields);
    if (!entry) {
      return NextResponse.json(
        { success: false, error: 'Knowledge entry not found' },
        { status: 404 },
      );
    }
    return NextResponse.json({ success: true, entry });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error updating knowledge entry:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
