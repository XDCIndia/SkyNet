import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { getArchiveSettings, listArchivedNodes, updateArchiveSettings, MAX_ARCHIVE_AFTER_DAYS } from '@/lib/node-archive';

export const dynamic = 'force-dynamic';

/** GET /api/v1/fleet/archive — archived nodes + archive settings (#1154). */
export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  try {
    const [settings, nodes] = await Promise.all([getArchiveSettings(), listArchivedNodes()]);
    return NextResponse.json({ success: true, data: { settings, nodes } });
  } catch (err: any) {
    // Migration 275 not applied yet — nothing is archived.
    if (String(err?.message ?? '').includes('does not exist')) {
      return NextResponse.json({ success: true, data: { settings: await getArchiveSettings(), nodes: [] } });
    }
    throw err;
  }
}

const SettingsSchema = z.object({
  archiveEnabled: z.boolean().optional(),
  archiveAfterDays: z.number().int().min(1).max(MAX_ARCHIVE_AFTER_DAYS).optional(),
});

/** PUT /api/v1/fleet/archive — set the silence period or opt out. Admin only. */
export async function PUT(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  if (!hasPermission(auth, 'admin')) return forbiddenResponse('Admin access required');

  const parsed = SettingsSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid settings', details: parsed.error.flatten() }, { status: 400 });
  }
  const settings = await updateArchiveSettings(parsed.data);
  return NextResponse.json({ success: true, data: { settings } });
}
