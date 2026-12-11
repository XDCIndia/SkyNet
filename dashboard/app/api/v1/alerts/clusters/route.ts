/**
 * GET /api/v1/alerts/clusters — grouped alert incidents (#749).
 *
 * The alert engine correlates simultaneous alerts into one grouped incident
 * (lib/alert-clustering.ts, migration 173) so a fleet-wide storm pages once
 * instead of per alert. This route lists clusters, newest activity first.
 *
 * Query params:
 *   ?status=active|acknowledged|resolved — filter by status
 *   ?limit=N                             — max rows (default 50, cap 200)
 *
 * Auth required: cluster membership reveals fleet topology and which alerts
 * correlate — same posture as /alerts/rules (#186).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { listClusters } from '@/lib/alert-clustering';

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const status = searchParams.get('status') ?? undefined;
  if (status && !['active', 'acknowledged', 'resolved'].includes(status)) {
    return NextResponse.json(
      { success: false, error: 'Invalid status — expected active, acknowledged or resolved' },
      { status: 400 }
    );
  }
  const limitParam = Number.parseInt(searchParams.get('limit') || '', 10);
  const limit = Number.isFinite(limitParam) ? limitParam : undefined;

  try {
    const clusters = await listClusters({ status, limit });
    return NextResponse.json({
      success: true,
      clusters,
      count: clusters.length,
    });
  } catch (error: any) {
    console.error('Error fetching alert clusters:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}
