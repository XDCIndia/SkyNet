/**
 * GET/POST /api/v1/incidents/[id]/summaries — stakeholder summaries (#748).
 *
 * Drafts live in skynet.incident_summaries (migration 169) and are rendered
 * from the incident row + its timeline by lib/incident-summaries.ts. Drafts
 * are also auto-generated on every incident state change; this route is the
 * manual path.
 *
 * GET  — list summaries for an incident, newest first. Auth required (same
 *        bar as the incident timeline route).
 * POST — generate a fresh draft. Body: { tone? = 'public', actor? = 'operator' }.
 *        tone is one of the templates in TONE_TEMPLATES: public | technical |
 *        executive.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createSummaryDraft,
  listIncidentSummaries,
  SUMMARY_TONES,
} from '@/lib/incident-summaries';

const SummaryPostSchema = z.object({
  tone: z.enum(SUMMARY_TONES).default('public'),
  actor: z.string().min(1).max(100).default('operator'),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const incidentId = parseInt((await params).id);
  if (isNaN(incidentId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid incident ID' },
      { status: 400 }
    );
  }

  try {
    const summaries = await listIncidentSummaries(incidentId);
    return NextResponse.json({
      success: true,
      incidentId,
      summaries,
      count: summaries.length,
    });
  } catch (error: any) {
    console.error('Error fetching incident summaries:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const incidentId = parseInt((await params).id);
  if (isNaN(incidentId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid incident ID' },
      { status: 400 }
    );
  }

  let body: z.infer<typeof SummaryPostSchema>;
  try {
    // An empty body is fine — all fields have defaults.
    const raw = await request.text();
    const parsed = SummaryPostSchema.safeParse(raw ? JSON.parse(raw) : {});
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

  try {
    const summary = await createSummaryDraft(incidentId, {
      tone: body.tone,
      actor: body.actor,
      generatedBy: 'manual',
    });
    return NextResponse.json({ success: true, summary });
  } catch (error: any) {
    const msg: string = error?.message ?? 'Unknown error';
    if (msg.includes('not found')) {
      return NextResponse.json({ success: false, error: msg }, { status: 404 });
    }
    console.error('Error generating incident summary:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
