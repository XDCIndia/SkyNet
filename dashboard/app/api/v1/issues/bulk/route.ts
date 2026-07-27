import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { z } from 'zod';

const BulkUpdateSchema = z.object({
  ids: z.array(z.union([z.string(), z.number()])).min(1).max(100),
  status: z.enum(['resolved', 'ignored', 'open']),
  resolvedBy: z.string().max(100).optional(),
});

async function postHandler(request: NextRequest) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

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

  const { ids, status, resolvedBy } = validationResult.data;
  const idStrings = ids.map(String);

  if (!idStrings.every((id) => /^\d+$/.test(id))) {
    return NextResponse.json(
      { error: 'Invalid issue IDs' },
      { status: 400 }
    );
  }

  const resolvedByValue = status === 'resolved' ? (resolvedBy || null) : null;

  const updateResult = await queryAll(
    `UPDATE skynet.issues
     SET status = $1,
         resolved_at = CASE WHEN $1 = 'resolved' THEN NOW() ELSE NULL END,
         resolved_by = CASE WHEN $1 = 'resolved' THEN $2 ELSE NULL END,
         last_seen = NOW()
     WHERE id = ANY($3::bigint[])
     RETURNING id, status, resolved_at, resolved_by`,
    [status, resolvedByValue, idStrings]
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
