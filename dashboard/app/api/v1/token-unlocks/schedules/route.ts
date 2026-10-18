import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { TOKEN_VESTING_COLUMNS, tokenToRaw } from '@/lib/token-unlocks';
import { z } from 'zod';

/**
 * Issue #689: CRUD for the token unlock/vesting tracker — schedule
 * definitions (token, allocation label, total/TGE amounts, vesting window,
 * cliff, payout interval) that drive the dashboard timeline served by
 * GET /api/v1/token-unlocks. All endpoints require authentication — schedule
 * definitions are operator configuration (same posture as
 * /api/v1/treasury/wallets, #758).
 *
 * total_amount / tge_amount are accepted in whole tokens (string or number)
 * and stored as raw smallest units using `decimals` (default 18). The
 * timeline is recomputed from the stored config on every read, so PATCHing
 * or DELETEing a schedule takes effect immediately.
 */

const isoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
  message: 'Expected an ISO 8601 timestamp',
});

const amount = z.union([z.string(), z.number()]);

const ScheduleCreateSchema = z
  .object({
    token_symbol: z.string().min(1).max(20),
    label: z.string().min(1).max(120),
    chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
      message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
    }).default(50),
    decimals: z.number().int().min(0).max(36).default(18),
    total_amount: amount,
    tge_amount: amount.default('0'),
    start_at: isoDate,
    cliff_at: isoDate.nullish(),
    end_at: isoDate,
    interval: z.enum(['once', 'monthly', 'quarterly']).default('monthly'),
    notes: z.string().max(500).nullish(),
  })
  .refine((s) => Date.parse(s.end_at) > Date.parse(s.start_at), {
    message: 'end_at must be after start_at',
  })
  .refine((s) => s.cliff_at == null ||
    (Date.parse(s.cliff_at) >= Date.parse(s.start_at) && Date.parse(s.cliff_at) <= Date.parse(s.end_at)), {
    message: 'cliff_at must be within [start_at, end_at]',
  });

const SchedulePatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    notes: z.string().max(500).nullish(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

function badRequest(message: string) {
  return NextResponse.json({ success: false, error: message }, { status: 400 });
}

/**
 * GET /api/v1/token-unlocks/schedules
 * List all vesting schedules (including paused ones), newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${TOKEN_VESTING_COLUMNS} FROM skynet.token_vesting_schedules ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/token-unlocks/schedules
 * Add a vesting schedule. Amounts are validated and converted to raw units
 * here so the stored row always satisfies the migration 193 CHECK
 * constraints.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, ScheduleCreateSchema);

  const totalRaw = tokenToRaw(validated.total_amount, validated.decimals);
  if (totalRaw == null || BigInt(totalRaw) <= 0n) {
    return badRequest('total_amount must be a positive decimal amount');
  }
  const tgeRaw = tokenToRaw(validated.tge_amount, validated.decimals);
  if (tgeRaw == null) {
    return badRequest('tge_amount must be a non-negative decimal amount');
  }
  if (BigInt(tgeRaw) > BigInt(totalRaw)) {
    return badRequest('tge_amount cannot exceed total_amount');
  }

  const result = await query(
    `INSERT INTO skynet.token_vesting_schedules
       (token_symbol, label, chain_id, decimals, total_amount, tge_amount,
        start_at, cliff_at, end_at, interval, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING ${TOKEN_VESTING_COLUMNS}`,
    [
      validated.token_symbol.toUpperCase(),
      validated.label,
      validated.chain_id,
      validated.decimals,
      totalRaw,
      tgeRaw,
      new Date(validated.start_at).toISOString(),
      validated.cliff_at != null ? new Date(validated.cliff_at).toISOString() : null,
      new Date(validated.end_at).toISOString(),
      validated.interval,
      validated.notes ?? null,
    ]
  );

  return NextResponse.json({ success: true, data: result.rows[0] }, { status: 201 });
}

/**
 * PATCH /api/v1/token-unlocks/schedules?id=<id>
 * Update label / notes / is_active. Amounts and dates are immutable — delete
 * and re-create the schedule to correct the vesting terms, so the timeline
 * history never silently rewrites itself.
 */
async function patchHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  if (!id || !/^\d+$/.test(id)) {
    return badRequest('Numeric schedule ID is required');
  }

  const validated = await validateBody(request, SchedulePatchSchema);

  const result = await query(
    `UPDATE skynet.token_vesting_schedules
        SET label = COALESCE($2, label),
            notes = CASE WHEN $3::boolean THEN $4 ELSE notes END,
            is_active = COALESCE($5, is_active),
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${TOKEN_VESTING_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.notes !== undefined,
      validated.notes ?? null,
      validated.is_active ?? null,
    ]
  );

  if (result.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Schedule not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, data: result.rows[0] });
}

/**
 * DELETE /api/v1/token-unlocks/schedules?id=<id>
 * Remove a schedule; its events disappear from the timeline on the next read.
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
    return badRequest('Numeric schedule ID is required');
  }

  const result = await query(
    'DELETE FROM skynet.token_vesting_schedules WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Schedule not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, message: 'Schedule deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PATCH = withErrorHandling(patchHandler);
export const DELETE = withErrorHandling(deleteHandler);
