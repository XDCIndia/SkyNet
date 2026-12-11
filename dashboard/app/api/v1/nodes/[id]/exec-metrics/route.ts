import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { execMetricsPercentiles, execMetricsSeries, type QueryFn } from '@/lib/db/queries/node-exec-metrics';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HOURS = 168;

/**
 * GET /api/v1/nodes/[id]/exec-metrics?hours=24
 * #1174 — block-processing performance (execution ms, Mgas/s) sampled from the
 * node's client logs: this node's p50/p95, the fleet p50/p95 for the same
 * client(s), and a series for charts. Empty when the agent does not ship logs
 * or migration 280 is not applied.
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
    const hours = Number.isFinite(hoursParam) ? Math.min(MAX_HOURS, Math.max(1, hoursParam)) : 24;

    const q: QueryFn = (text, p) => query(text, p as any[]) as any;
    let node: unknown[] = [];
    let fleet: unknown[] = [];
    let series: unknown[] = [];
    try {
      [node, fleet, series] = await Promise.all([
        execMetricsPercentiles(q, hours, id),
        execMetricsPercentiles(q, hours, null),
        execMetricsSeries(q, id, hours),
      ]);
    } catch (e: any) {
      if (!String(e?.message).includes('does not exist')) throw e; // migration 280 not applied
    }
    return NextResponse.json({ success: true, data: { nodeId: id, hours, node, fleet, series } });
  } catch (error: any) {
    console.error('Error loading exec metrics:', error);
    return NextResponse.json({ error: 'Failed to load exec metrics', code: 'INTERNAL_ERROR' }, { status: 500 });
  }
}
