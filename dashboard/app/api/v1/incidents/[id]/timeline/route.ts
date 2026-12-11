/**
 * GET/POST /api/v1/incidents/[id]/timeline — incident timeline (#645).
 *
 * The timeline (skynet.incident_timeline, migration 158) is the append-only
 * event log behind the incident workflow: declaration, lifecycle transitions,
 * role assignments, auto-captured alerts and node-state snapshots, operator
 * notes, status-page prompts, and postmortem generation.
 *
 * GET  — list events oldest-first. Auth required (events may carry
 *        ops-sensitive node/alert metadata, same bar as the authed incident
 *        payload in /api/v1/incidents).
 * POST — append a manual event. Body: { message, eventType? = 'note',
 *        actor? = 'operator', metadata? }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  getIncidentTimeline,
  recordTimelineEvent,
  TIMELINE_EVENT_TYPES,
} from '@/lib/incident-workflow';

const TimelinePostSchema = z.object({
  message: z.string().min(1).max(2000),
  eventType: z.enum(TIMELINE_EVENT_TYPES).default('note'),
  actor: z.string().min(1).max(100).default('operator'),
  metadata: z.record(z.unknown()).optional(),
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
    const events = await getIncidentTimeline(incidentId);
    return NextResponse.json({
      success: true,
      incidentId,
      events,
      count: events.length,
    });
  } catch (error: any) {
    console.error('Error fetching incident timeline:', error);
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

  let body: z.infer<typeof TimelinePostSchema>;
  try {
    const parsed = TimelinePostSchema.safeParse(await request.json());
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
    await recordTimelineEvent(incidentId, body.eventType, body.message, {
      actor: body.actor,
      metadata: body.metadata,
    });
    const events = await getIncidentTimeline(incidentId);
    return NextResponse.json({
      success: true,
      incidentId,
      events,
      count: events.length,
    });
  } catch (error: any) {
    // FK violation → the incident does not exist.
    if (error?.code === '23503') {
      return NextResponse.json(
        { success: false, error: 'Incident not found' },
        { status: 404 }
      );
    }
    console.error('Error appending incident timeline event:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}
