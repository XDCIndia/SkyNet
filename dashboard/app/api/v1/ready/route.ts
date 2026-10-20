/**
 * GET /api/v1/ready (#1177)
 *
 * Readiness probe, no auth. 200 only when buildHealthPayload() reports `ok`
 * (DB read/write, websocket, jobs, ingest and collector freshness); any
 * other state is 503 so the pod leaves service without being restarted.
 * /api/v1/health keeps its own 200/503/500 contract for external monitors.
 */
import { NextResponse } from 'next/server';
import { buildHealthPayload } from '@/lib/health';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  try {
    const { status, components, chain } = await buildHealthPayload();
    return NextResponse.json(
      { status: status === 'ok' ? 'ready' : 'not_ready', components, lag_seconds: chain.lag_seconds },
      { status: status === 'ok' ? 200 : 503 }
    );
  } catch {
    return NextResponse.json({ status: 'not_ready' }, { status: 503 });
  }
}
