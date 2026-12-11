/**
 * GET/POST /api/v1/alerts/[id]/investigations — alert evidence reports (#746).
 *
 * Investigations live in skynet.alert_investigations (migration 172) and are
 * rendered by the autonomous alert-investigation agent
 * (lib/alert-investigator.ts). One investigation is auto-generated when the
 * alert fires; this route lists them and allows manual re-runs (e.g. after
 * more evidence has accumulated).
 *
 * GET  — list investigations for an alert, newest first. Auth required.
 * POST — run a fresh investigation now. Body: { actor? } (all fields optional).
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  investigateAlert,
  listInvestigations,
} from '@/lib/alert-investigator';

const InvestigatePostSchema = z.object({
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

  const alertId = parseInt((await params).id, 10);
  if (isNaN(alertId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid alert ID' },
      { status: 400 }
    );
  }

  try {
    const investigations = await listInvestigations(alertId);
    return NextResponse.json({
      success: true,
      alertId,
      investigations,
      count: investigations.length,
    });
  } catch (error: any) {
    console.error('Error fetching alert investigations:', error);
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

  const alertId = parseInt((await params).id, 10);
  if (isNaN(alertId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid alert ID' },
      { status: 400 }
    );
  }

  try {
    // Body is optional — all fields have defaults. Parse leniently.
    const raw = await request.text();
    if (raw) {
      const parsed = InvestigatePostSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return NextResponse.json(
          { success: false, error: 'Validation failed', details: parsed.error.errors },
          { status: 400 }
        );
      }
    }
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  try {
    const investigation = await investigateAlert(alertId, { triggeredBy: 'manual' });
    return NextResponse.json({ success: true, investigation });
  } catch (error: any) {
    const msg: string = error?.message ?? 'Unknown error';
    if (msg.includes('not found')) {
      return NextResponse.json({ success: false, error: msg }, { status: 404 });
    }
    console.error('Error running alert investigation:', error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
