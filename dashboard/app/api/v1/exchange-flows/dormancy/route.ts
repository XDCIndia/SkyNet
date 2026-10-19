import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { DORMANCY_WATCH_COLUMNS } from '@/lib/exchange-flows';
import { z } from 'zod';

/**
 * Issue #676: CRUD for dormancy watches — addresses monitored for
 * dormant-wallet wakes. The ExchangeFlowsPoller checks every sender in the
 * blocks it scans against this watchlist: the first observed send baselines
 * last_active_*; a later send after >= dormant_after_days of silence fires
 * a 'dormancy_wake' alert. All endpoints require authentication — watch
 * definitions reveal which addresses an operator monitors (same posture as
 * /api/v1/treasury/wallets, #758).
 *
 * min_amount_xdc is accepted in XDC for operator convenience and stored as
 * wei; sends below it do not count as activity (0 = every send counts).
 */

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// DB CHECK constraint and RPC calls use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

function xdcToWei(xdc: number): string {
  // Avoid float dust: split on the decimal point before scaling by 1e18.
  const parts = String(xdc).split('.');
  const whole = parts[0] ?? '0';
  const frac = parts[1] ?? '';
  const wei = BigInt(whole) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18));
  return wei.toString(10);
}

const WatchCreateSchema = z.object({
  address: z
    .string()
    .regex(/^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/, 'Invalid address format'),
  label: z.string().min(1).max(120),
  chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  dormant_after_days: z.number().int().min(1).max(3650).default(90),
  min_amount_xdc: z.number().min(0).max(1e12).default(0),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
});

const WatchPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    dormant_after_days: z.number().int().min(1).max(3650).optional(),
    min_amount_xdc: z.number().min(0).max(1e12).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/exchange-flows/dormancy
 * List all dormancy watches, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${DORMANCY_WATCH_COLUMNS} FROM skynet.dormancy_watches ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/exchange-flows/dormancy
 * Add an address to the dormancy watchlist. Duplicate (chain, address)
 * returns the existing watch with 200 instead of erroring.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, WatchCreateSchema);

  const result = await query(
    `INSERT INTO skynet.dormancy_watches
       (address, label, chain_id, dormant_after_days, min_amount_wei, severity)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (chain_id, lower(address))
     DO UPDATE SET updated_at = skynet.dormancy_watches.updated_at
     RETURNING ${DORMANCY_WATCH_COLUMNS}, (xmax = 0) AS created`,
    [
      normalizeAddress(validated.address),
      validated.label,
      validated.chain_id,
      validated.dormant_after_days,
      xdcToWei(validated.min_amount_xdc),
      validated.severity,
    ]
  );

  const row = result.rows[0];
  const created = row?.created !== false;
  if (row) delete row.created;

  return NextResponse.json(
    { success: true, data: row, deduplicated: !created },
    { status: created ? 201 : 200 }
  );
}

/**
 * PATCH /api/v1/exchange-flows/dormancy?id=<id>
 * Update label / dormancy window / min amount / severity / is_active.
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
    return NextResponse.json(
      { success: false, error: 'Numeric watch ID is required' },
      { status: 400 }
    );
  }

  const validated = await validateBody(request, WatchPatchSchema);

  const result = await query(
    `UPDATE skynet.dormancy_watches
        SET label = COALESCE($2, label),
            dormant_after_days = COALESCE($3, dormant_after_days),
            min_amount_wei = COALESCE($4, min_amount_wei),
            severity = COALESCE($5, severity),
            is_active = COALESCE($6, is_active),
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${DORMANCY_WATCH_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.dormant_after_days ?? null,
      validated.min_amount_xdc != null ? xdcToWei(validated.min_amount_xdc) : null,
      validated.severity ?? null,
      validated.is_active ?? null,
    ]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Watch not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, data: result.rows[0] });
}

/**
 * DELETE /api/v1/exchange-flows/dormancy?id=<id>
 * Remove an address from the dormancy watchlist. Alerts already fired by it
 * are kept (history).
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
      { success: false, error: 'Numeric watch ID is required' },
      { status: 400 }
    );
  }

  const result = await query(
    'DELETE FROM skynet.dormancy_watches WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Watch not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: 'Watch deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PATCH = withErrorHandling(patchHandler);
export const DELETE = withErrorHandling(deleteHandler);
