/**
 * POST /api/v1/alerts/clusters/[id]/feedback — operator feedback (#749).
 *
 * Records the operator-confirmed origin node and outcome for a grouped
 * incident. This is the learning signal for probable-origin ranking:
 * nodes/rule-types confirmed as origins get a higher prior in future
 * clusters, and clusters marked 'false_positive' are excluded from the
 * ranking history (lib/alert-clustering.ts, migration 173).
 *
 * Body: { origin_node_id?: string | null, outcome: 'confirmed' | 'false_positive', by?: string }
 * Auth required: feedback steers future alert ranking — unauth writes would
 * let an attacker train the ranker to hide the real origin.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { CLUSTER_FEEDBACK_OUTCOMES, recordClusterFeedback } from '@/lib/alert-clustering';

const FeedbackSchema = z.object({
  origin_node_id: z.string().uuid().nullable().optional(),
  outcome: z.enum(CLUSTER_FEEDBACK_OUTCOMES),
  by: z.string().min(1).max(100).default('operator'),
});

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

  const clusterId = parseInt((await params).id, 10);
  if (isNaN(clusterId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid cluster ID' },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  const parsed = FeedbackSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    );
  }

  try {
    const cluster = await recordClusterFeedback(clusterId, {
      originNodeId: parsed.data.origin_node_id ?? null,
      outcome: parsed.data.outcome,
      by: parsed.data.by,
    });
    if (!cluster) {
      return NextResponse.json(
        { success: false, error: 'Cluster not found' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, cluster });
  } catch (error: any) {
    console.error('Error recording cluster feedback:', error);
    return NextResponse.json(
      { success: false, error: error?.message ?? 'Unknown error' },
      { status: 500 }
    );
  }
}
