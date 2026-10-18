import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { isSilenceActive, SILENCE_MATCHER_NAMES } from '@/lib/alert-silences';
import { z } from 'zod';

// Alertmanager-style matcher list, AND semantics (Issue #496)
const MatcherSchema = z.object({
  name: z.enum(SILENCE_MATCHER_NAMES),
  value: z.string().min(1).max(200),
  is_regex: z.boolean().default(false),
});

const SilenceCreateSchema = z
  .object({
    matchers: z.array(MatcherSchema).min(1).max(10),
    starts_at: z.coerce.date().optional(),
    ends_at: z.coerce.date(),
    reason: z.string().max(500).default(''),
    created_by: z.string().min(1).max(100).default('api'),
  })
  .refine((s) => s.ends_at > (s.starts_at ?? new Date()), {
    message: 'ends_at must be after starts_at',
  });

/**
 * Validate that every regex matcher compiles. Invalid patterns would never
 * match in the engine, so reject them here instead of silently dead silences.
 */
function validateRegexMatchers(matchers: z.infer<typeof MatcherSchema>[]): string | null {
  for (const m of matchers) {
    if (m.is_regex) {
      try {
        new RegExp(m.value);
      } catch {
        return `Invalid regex in matcher "${m.name}": ${m.value}`;
      }
    }
  }
  return null;
}

/**
 * GET /api/v1/alerts/silences
 * List silences, newest first. ?active=true filters to currently-active ones.
 * Requires authentication: silence definitions reveal which nodes/alert types
 * an operator has muted — useful recon for an attacker planning to stay
 * below alarm thresholds (same posture as /alerts/rules, #186).
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const { searchParams } = new URL(request.url);
  const activeOnly = searchParams.get('active') === 'true';

  const rows = await queryAll(
    `SELECT id, matchers, starts_at, ends_at, reason, created_by, created_at
     FROM skynet.alert_silences
     ${activeOnly ? 'WHERE starts_at <= NOW() AND ends_at > NOW()' : ''}
     ORDER BY created_at DESC
     LIMIT 200`
  );

  const now = new Date();
  const silences = rows.map((row: any) => ({
    ...row,
    active: isSilenceActive(row, now),
  }));

  return NextResponse.json({
    success: true,
    data: silences,
  });
}

/**
 * POST /api/v1/alerts/silences
 * Create a silence. Requires authentication (#186 posture): unauth creation
 * is denial-of-service on observability — it mutes the alerts that would
 * report an attack.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await request.json();
  const validated = SilenceCreateSchema.parse(body);

  const regexError = validateRegexMatchers(validated.matchers);
  if (regexError) {
    return NextResponse.json(
      { success: false, error: regexError },
      { status: 400 }
    );
  }

  const result = await query(
    `INSERT INTO skynet.alert_silences (matchers, starts_at, ends_at, reason, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, matchers, starts_at, ends_at, reason, created_by, created_at`,
    [
      JSON.stringify(validated.matchers),
      validated.starts_at ?? new Date(),
      validated.ends_at,
      validated.reason,
      validated.created_by,
    ]
  );

  return NextResponse.json({
    success: true,
    data: result.rows[0],
  }, { status: 201 });
}

/**
 * DELETE /api/v1/alerts/silences?id=<id>
 * Remove a silence (Alertmanager "expire now"). Requires authentication.
 */
async function deleteHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id || !/^\d+$/.test(id)) {
    return NextResponse.json(
      { success: false, error: 'Numeric silence ID is required' },
      { status: 400 }
    );
  }

  const result = await query(
    'DELETE FROM skynet.alert_silences WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Silence not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({
    success: true,
    message: 'Silence deleted',
  });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const DELETE = withErrorHandling(deleteHandler);
