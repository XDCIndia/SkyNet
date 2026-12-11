import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { z } from 'zod';

const ParamsSchema = z.object({
  id: z.string().min(1),
});

const BodySchema = z.object({
  resolvedBy: z.string().max(100).optional(),
});

async function postHandler(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  // Validate issue ID
  const id = (await params).id;
  const validationResult = ParamsSchema.safeParse({ id });
  if (!validationResult.success) {
    return NextResponse.json(
      { error: 'Invalid issue ID' },
      { status: 400 }
    );
  }

  const { id: validatedId } = validationResult.data;

  // Optional resolver attribution
  let resolvedBy: string | undefined;
  try {
    const body = await request.json();
    const bodyResult = BodySchema.safeParse(body);
    if (bodyResult.success) {
      resolvedBy = bodyResult.data.resolvedBy;
    }
  } catch {
    // No body is acceptable
  }

  // Check if issue exists
  const issueResult = await queryAll(
    `SELECT id, status, title, node_name FROM skynet.issues WHERE id = $1`,
    [validatedId]
  );

  if (issueResult.length === 0) {
    return NextResponse.json(
      { error: 'Issue not found' },
      { status: 404 }
    );
  }

  const issue = issueResult[0];

  if (issue.status === 'resolved') {
    return NextResponse.json(
      { error: 'Issue is already resolved' },
      { status: 409 }
    );
  }

  // Mark issue as resolved
  const updateResult = await queryAll(
    `UPDATE skynet.issues
     SET status = 'resolved',
         resolved_at = NOW(),
         resolved_by = $2,
         last_seen = NOW()
     WHERE id = $1
     RETURNING id, status, resolved_at, resolved_by, last_seen`,
    [validatedId, resolvedBy || null]
  );

  logger.info(`Issue resolved: ${validatedId} - ${issue.title} (${issue.node_name})`);

  return NextResponse.json({
    success: true,
    data: {
      id: updateResult[0].id,
      status: updateResult[0].status,
      resolvedAt: updateResult[0].resolved_at,
      resolvedBy: updateResult[0].resolved_by,
      lastSeen: updateResult[0].last_seen,
    },
  });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export an exact-signature delegate instead (#658).
const wrappedPost = withErrorHandling(postHandler);
export const POST = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => wrappedPost(request, context);
