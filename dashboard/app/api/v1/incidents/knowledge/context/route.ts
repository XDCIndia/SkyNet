/**
 * GET /api/v1/incidents/knowledge/context — agent-facing context lookup (#752).
 *
 * Given a new incident's shape (type, title/message), returns the most
 * relevant past incidents from the knowledge base plus a pre-rendered
 * markdown block (`context`) suitable for embedding directly in an AI
 * agent's prompt (alert investigation #746, runbook engine #751).
 *
 * Params: type?, title?, limit? (default 10, max 100). At least one of
 * type/title should be supplied; with neither, the most recent entries are
 * returned. Auth required, same bar as the knowledge search route.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import {
  formatEntriesForAgent,
  getAgentContext,
  MAX_SEARCH_LIMIT,
} from '@/lib/incident-knowledge-base';

const ContextQuerySchema = z.object({
  type: z.string().min(1).max(50).optional(),
  title: z.string().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
});

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const parsed = ContextQuerySchema.safeParse({
    type: searchParams.get('type') ?? undefined,
    title: searchParams.get('title') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid query parameters', details: parsed.error.errors },
      { status: 400 },
    );
  }

  try {
    const entries = await getAgentContext(parsed.data);
    return NextResponse.json({
      success: true,
      entries,
      count: entries.length,
      context: formatEntriesForAgent(entries),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error building agent context:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
