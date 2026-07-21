import { NextResponse } from 'next/server';
import { listRunbooks, listRuns } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/runbooks
 * Lists runbook templates and currently active runs (operator dashboard).
 */
export async function GET() {
  try {
    const [runbooks, runs] = await Promise.all([listRunbooks(), listRuns(20)]);

    const activeRuns = runs.filter(
      (r: { status: string }) => r.status === 'running' || r.status === 'awaiting_approval'
    );

    return NextResponse.json(
      { success: true, data: { runbooks, activeRuns } },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Runbooks list error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
