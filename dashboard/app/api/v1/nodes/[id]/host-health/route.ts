import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { hostHealthSeries, latestHostHealth, type QueryFn } from '@/lib/db/queries/host-health';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HOURS = 168;

/**
 * GET /api/v1/nodes/[id]/host-health?hours=6
 * #1170 #1179 #1180 #1181 #1182 #1184 — latest agent host-health sample plus a
 * series for charts. `latest` is null when the node's agent does not report the
 * block (old agent) or migration 265 is not applied; fields the agent could not
 * measure are absent, never zero.
 * Auth: Bearer API key (anonymous dashboard read allowed, like /disk-full-eta).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    let auth: { valid: boolean; nodeId?: string; error?: string } = { valid: true };
    if (!isDashboardReadRequest(request)) {
      auth = await authenticateRequest(request);
      if (!auth.valid) return authFailureResponse(auth);
    }
    const { id } = await params;
    if (!id || !UUID_REGEX.test(id)) return NextResponse.json({ error: 'invalid node id' }, { status: 400 });
    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json({ error: 'API key does not have access to this node', code: 'FORBIDDEN' }, { status: 403 });
    }

    const hoursParam = Number.parseInt(new URL(request.url).searchParams.get('hours') ?? '', 10);
    const hours = Number.isFinite(hoursParam) ? Math.min(MAX_HOURS, Math.max(1, hoursParam)) : 6;

    const q: QueryFn = (text, p) => query(text, p as any[]) as any;
    let latest = null;
    let series: { collected_at: string; data: unknown }[] = [];
    try {
      [latest, series] = await Promise.all([latestHostHealth(q, id), hostHealthSeries(q, id, hours)]);
    } catch (e: any) {
      if (!String(e?.message).includes('does not exist')) throw e; // migration 265 not applied
    }

    return NextResponse.json({
      success: true,
      data: {
        nodeId: id,
        hours,
        latest: latest && { collectedAt: latest.collected_at, bootTime: latest.boot_time, plannedMaintenance: latest.planned_maintenance, ...latest.data },
        series: series.map((r) => ({ collectedAt: r.collected_at, ...(r.data as object) })),
      },
    });
  } catch (error: any) {
    console.error('Error loading host health:', error);
    return NextResponse.json({ error: 'Failed to load host health', code: 'INTERNAL_ERROR' }, { status: 500 });
  }
}
