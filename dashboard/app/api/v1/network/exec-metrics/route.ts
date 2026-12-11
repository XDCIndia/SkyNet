import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { execMetricsPercentiles, type QueryFn } from '@/lib/db/queries/node-exec-metrics';

const MAX_HOURS = 168;

/**
 * GET /api/v1/network/exec-metrics?hours=24
 * #1174 - fleet block-processing performance grouped by client: Mgas/s and
 * execution-ms p50/p95 from skynet.node_exec_metrics. Empty when no agent ships
 * samples or migration 280 is not applied.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) return authFailureResponse(auth);
    }
    const h = Number.parseInt(new URL(request.url).searchParams.get('hours') ?? '', 10);
    const hours = Number.isFinite(h) ? Math.min(MAX_HOURS, Math.max(1, h)) : 24;
    const q: QueryFn = (text, p) => query(text, p as any[]) as any;
    let clients: unknown[] = [];
    try {
      clients = await execMetricsPercentiles(q, hours, null);
    } catch (e: any) {
      if (!String(e?.message).includes('does not exist')) throw e;
    }
    return NextResponse.json({ success: true, data: { hours, clients } });
  } catch (error: any) {
    console.error('Error loading fleet exec metrics:', error);
    return NextResponse.json({ error: 'Failed to load exec metrics', code: 'INTERNAL_ERROR' }, { status: 500 });
  }
}
