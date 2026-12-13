/**
 * GET/PATCH /api/v1/incidents/[id]/summaries/[summaryId] — single summary (#748).
 *
 * GET   — fetch one summary (the draft the operator is editing).
 * PATCH — two modes, combinable in one call (edit-then-publish):
 *           { content }                  — edit-before-publish; drafts only,
 *                                          published summaries are immutable.
 *           { publish: true, channels? } — one-click publish to the status
 *                                          page and/or Telegram. channels
 *                                          defaults to both.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  getSummaryById,
  publishSummary,
  updateSummaryDraft,
  PUBLISH_CHANNELS,
  type IncidentSummaryRow,
} from '@/lib/incident-summaries';

const SummaryPatchSchema = z.object({
  content: z.string().min(1).max(10_000).optional(),
  publish: z.boolean().optional(),
  channels: z.array(z.enum(PUBLISH_CHANNELS)).min(1).optional(),
  actor: z.string().min(1).max(100).default('operator'),
});

async function parseIds(
  params: Promise<{ id: string; summaryId: string }>,
): Promise<{ incidentId: number; summaryId: number } | NextResponse> {
  const { id, summaryId } = await params;
  const incidentId = parseInt(id);
  const summary = parseInt(summaryId);
  if (isNaN(incidentId) || isNaN(summary)) {
    return NextResponse.json(
      { success: false, error: 'Invalid incident or summary ID' },
      { status: 400 }
    );
  }
  return { incidentId, summaryId: summary };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; summaryId: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const ids = await parseIds(params);
  if (ids instanceof NextResponse) return ids;

  try {
    const summary = await getSummaryById(ids.incidentId, ids.summaryId);
    if (!summary) {
      return NextResponse.json(
        { success: false, error: 'Summary not found' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, summary });
  } catch (error: any) {
    console.error('Error fetching incident summary:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; summaryId: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const ids = await parseIds(params);
  if (ids instanceof NextResponse) return ids;

  let body: z.infer<typeof SummaryPatchSchema>;
  try {
    const parsed = SummaryPatchSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: parsed.error.errors },
        { status: 400 }
      );
    }
    body = parsed.data;
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  if (body.content === undefined && !body.publish) {
    return NextResponse.json(
      { success: false, error: 'Nothing to do: pass content and/or publish: true' },
      { status: 400 }
    );
  }

  try {
    let summary: IncidentSummaryRow | undefined;
    if (body.content !== undefined) {
      summary = await updateSummaryDraft(ids.incidentId, ids.summaryId, body.content, body.actor);
    }

    if (body.publish) {
      const channels = body.channels ?? [...PUBLISH_CHANNELS];
      const result = await publishSummary(ids.incidentId, ids.summaryId, channels, body.actor);
      return NextResponse.json({
        success: true,
        summary: result.summary,
        outcomes: result.outcomes,
      });
    }

    return NextResponse.json({ success: true, summary });
  } catch (error: any) {
    const msg: string = error?.message ?? 'Unknown error';
    if (msg.includes('not found')) {
      return NextResponse.json({ success: false, error: msg }, { status: 404 });
    }
    if (msg.includes('already published')) {
      return NextResponse.json({ success: false, error: msg }, { status: 409 });
    }
    console.error('Error updating incident summary:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
