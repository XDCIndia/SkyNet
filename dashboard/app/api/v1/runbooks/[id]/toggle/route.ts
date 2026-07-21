import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { setRunbookState } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/runbooks/[id]/toggle
 * Operator-authenticated. Body: { is_active?: boolean, mode?: 'dry-run' | 'live' }
 *
 * Switching a runbook to 'live' is the explicit trust decision — until then
 * it only simulates.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(req);
    if (!auth.valid || !hasPermission(auth, '*')) {
      return NextResponse.json(
        { success: false, error: 'Operator API key required.' },
        { status: 401 }
      );
    }

    const { id } = await params;
    const body = await req.json().catch(() => ({}));

    const fields: { is_active?: boolean; mode?: 'dry-run' | 'live' } = {};
    if (typeof body.is_active === 'boolean') fields.is_active = body.is_active;
    if (body.mode === 'dry-run' || body.mode === 'live') fields.mode = body.mode;

    if (Object.keys(fields).length === 0) {
      return NextResponse.json(
        { success: false, error: 'Provide is_active and/or mode.' },
        { status: 400 }
      );
    }

    const updated = await setRunbookState(id, fields);
    if (!updated) {
      return NextResponse.json(
        { success: false, error: 'Runbook not found.' },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, data: { id, ...fields } });
  } catch (error) {
    console.error('Runbook toggle error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
