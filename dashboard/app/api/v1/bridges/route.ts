import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { BRIDGE_COLUMNS, TOTAL_SUPPLY_SELECTOR } from '@/lib/bridge-invariants';
import { z } from 'zod';

/**
 * Issue #747: CRUD for bridge invariant watches (lock/mint parity monitoring).
 * All endpoints require authentication — watch definitions reveal which
 * bridges an operator monitors (same posture as /api/v1/watches, #505).
 */

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// eth_call filter and the DB CHECK constraints use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

const ADDRESS_RE = /^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/;
// 4-byte function selector, e.g. totalSupply() = 0x18160ddd.
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;

const BridgeCreateSchema = z.object({
  label: z.string().min(1).max(120),
  asset: z.string().min(1).max(40),
  lock_chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'lock_chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  lock_address: z.string().regex(ADDRESS_RE, 'Invalid lock_address format'),
  lock_calldata: z
    .string()
    .regex(SELECTOR_RE, 'lock_calldata must be a 4-byte selector (e.g. 0x18160ddd)'),
  mint_chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'mint_chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  mint_address: z.string().regex(ADDRESS_RE, 'Invalid mint_address format'),
  mint_calldata: z
    .string()
    .regex(SELECTOR_RE, 'mint_calldata must be a 4-byte selector (e.g. 0x18160ddd)')
    .default(TOTAL_SUPPLY_SELECTOR),
  tolerance_pct: z.number().min(0).max(100).default(0),
  severity: z.enum(['critical', 'warning', 'info']).default('critical'),
});

const BridgePatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    tolerance_pct: z.number().min(0).max(100).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

function parseId(request: NextRequest): string | null {
  const id = new URL(request.url).searchParams.get('id');
  return id && /^\d+$/.test(id) ? id : null;
}

/**
 * GET /api/v1/bridges
 * List all bridge watches, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${BRIDGE_COLUMNS} FROM skynet.bridge_watches ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/bridges
 * Create a bridge watch. mint_calldata defaults to ERC-20 totalSupply().
 * Duplicate (lock chain+address, mint chain+address) returns the existing
 * watch with 200 instead of erroring.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, BridgeCreateSchema);

  const result = await query(
    `INSERT INTO skynet.bridge_watches
       (label, asset, lock_chain_id, lock_address, lock_calldata,
        mint_chain_id, mint_address, mint_calldata, tolerance_pct, severity)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (lock_chain_id, lower(lock_address), mint_chain_id, lower(mint_address))
     DO UPDATE SET updated_at = skynet.bridge_watches.updated_at
     RETURNING ${BRIDGE_COLUMNS}, (xmax = 0) AS created`,
    [
      validated.label,
      validated.asset,
      validated.lock_chain_id,
      normalizeAddress(validated.lock_address),
      validated.lock_calldata.toLowerCase(),
      validated.mint_chain_id,
      normalizeAddress(validated.mint_address),
      validated.mint_calldata.toLowerCase(),
      validated.tolerance_pct,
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
 * PATCH /api/v1/bridges?id=<id>
 * Update label / tolerance_pct / severity / is_active. Re-activating a watch
 * clears its errored state so the next poll starts clean.
 */
async function patchHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = parseId(request);
  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Numeric bridge watch ID is required' },
      { status: 400 }
    );
  }

  const validated = await validateBody(request, BridgePatchSchema);

  const result = await query(
    `UPDATE skynet.bridge_watches
        SET label = COALESCE($2, label),
            tolerance_pct = COALESCE($3, tolerance_pct),
            severity = COALESCE($4, severity),
            is_active = COALESCE($5, is_active),
            last_error = CASE WHEN $5::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $5::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${BRIDGE_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.tolerance_pct ?? null,
      validated.severity ?? null,
      validated.is_active ?? null,
    ]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Bridge watch not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, data: result.rows[0] });
}

/**
 * DELETE /api/v1/bridges?id=<id>
 * Remove a bridge watch. Alerts already fired by it are kept (history).
 */
async function deleteHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = parseId(request);
  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Numeric bridge watch ID is required' },
      { status: 400 }
    );
  }

  const result = await query(
    'DELETE FROM skynet.bridge_watches WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Bridge watch not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: 'Bridge watch deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PATCH = withErrorHandling(patchHandler);
export const DELETE = withErrorHandling(deleteHandler);
