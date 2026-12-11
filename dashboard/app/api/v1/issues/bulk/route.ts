import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { z } from 'zod';

const BulkUpdateSchema = z
  .object({
    ids: z.array(z.union([z.string(), z.number()])).min(1).max(100),
    status: z.enum(['resolved', 'ignored', 'open']),
    resolvedBy: z.string().max(100).optional(),
    // #102 — a reason is required when bulk-closing (status: 'resolved') so
    // the "why" is captured and can be surfaced in the issue timeline.
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .refine((data) => data.status !== 'resolved' || !!data.reason, {
    message: 'reason is required when bulk-resolving issues',
    path: ['reason'],
  });

async function postHandler(request: NextRequest) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  // Parse and validate request body
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  const validationResult = BulkUpdateSchema.safeParse(body);
  if (!validationResult.success) {
    return NextResponse.json(
      { error: 'Invalid request body', details: validationResult.error.errors },
      { status: 400 }
    );
  }

  const { ids, status, resolvedBy, reason } = validationResult.data;
  const idStrings = ids.map(String);

  if (!idStrings.every((id) => /^\d+$/.test(id))) {
    return NextResponse.json(
      { error: 'Invalid issue IDs' },
      { status: 400 }
    );
  }

  const resolvedByValue = status === 'resolved' ? (resolvedBy || null) : null;
  const reasonValue = status === 'resolved' ? (reason || null) : null;

  const updateResult = await queryAll(
    `UPDATE skynet.issues
     SET status = $1,
         resolved_at = CASE WHEN $1 = 'resolved' THEN NOW() ELSE NULL END,
         resolved_by = CASE WHEN $1 = 'resolved' THEN $2 ELSE NULL END,
         resolution_note = CASE WHEN $1 = 'resolved' THEN $4 ELSE NULL END,
         last_seen = NOW()
     WHERE id = ANY($3::bigint[])
     RETURNING id, status, resolved_at, resolved_by, resolution_note`,
    [status, resolvedByValue, idStrings, reasonValue]
  );

  logger.info(`Bulk updated ${updateResult.length} issues to ${status}`);

  return NextResponse.json({
    success: true,
    data: {
      updated: updateResult.length,
      status,
      issues: updateResult,
    },
  });
}

export const POST = withErrorHandling(postHandler);
