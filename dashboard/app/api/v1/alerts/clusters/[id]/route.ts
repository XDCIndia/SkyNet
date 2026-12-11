/**
 * GET /api/v1/alerts/clusters/[id] — one grouped incident (#749).
 *
 * Returns the cluster with its member alerts ordered by probable-origin
 * score (highest first), including the human-readable reasons behind each
 * score (lib/alert-clustering.ts). Auth required — same posture as the
 * cluster list (#186).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { getCluster } from '@/lib/alert-clustering';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const clusterId = parseInt((await params).id, 10);
  if (isNaN(clusterId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid cluster ID' },
      { status: 400 }
    );
  }

  try {
    const cluster = await getCluster(clusterId);
    if (!cluster) {
      return NextResponse.json(
        { success: false, error: 'Cluster not found' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, cluster });
  } catch (error: any) {
    console.error('Error fetching alert cluster:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}
