import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { TREASURY_WALLET_COLUMNS } from '@/lib/treasury-watch';
import { z } from 'zod';

/**
 * Issue #758: CRUD for the treasury watchlist — labeled foundation/ecosystem
 * wallets (Safes and EOAs) monitored for balance/large-outflow movement and
 * Safe config drift (owner/threshold/module/guard changes). All endpoints
 * require authentication — watch definitions reveal which wallets an
 * operator monitors (same posture as /alerts/rules, #186).
 *
 * outflow_threshold_xdc is accepted in XDC for operator convenience and
 * stored as wei; 0 disables outflow alerting for the wallet.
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

const WalletCreateSchema = z.object({
  address: z
    .string()
    .regex(/^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/, 'Invalid address format'),
  label: z.string().min(1).max(120),
  chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  wallet_type: z.enum(['safe', 'eoa']).default('safe'),
  outflow_threshold_xdc: z.number().min(0).max(1e12).default(0),
  severity: z.enum(['critical', 'warning', 'info']).default('critical'),
});

const WalletPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    wallet_type: z.enum(['safe', 'eoa']).optional(),
    outflow_threshold_xdc: z.number().min(0).max(1e12).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/treasury/wallets
 * List all watched treasury wallets, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${TREASURY_WALLET_COLUMNS} FROM skynet.treasury_wallets ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/treasury/wallets
 * Add a wallet to the watchlist. Duplicate (chain, address) returns the
 * existing wallet with 200 instead of erroring.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, WalletCreateSchema);

  const result = await query(
    `INSERT INTO skynet.treasury_wallets
       (address, label, chain_id, wallet_type, outflow_threshold_wei, severity)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (chain_id, lower(address))
     DO UPDATE SET updated_at = skynet.treasury_wallets.updated_at
     RETURNING ${TREASURY_WALLET_COLUMNS}, (xmax = 0) AS created`,
    [
      normalizeAddress(validated.address),
      validated.label,
      validated.chain_id,
      validated.wallet_type,
      xdcToWei(validated.outflow_threshold_xdc),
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
 * PATCH /api/v1/treasury/wallets?id=<id>
 * Update label / wallet_type / outflow threshold / severity / is_active.
 * Re-activating a wallet clears its errored state so the next poll starts
 * clean. Changing wallet_type resets the stored Safe config snapshot so the
 * next poll re-baselines instead of alerting on a spurious diff.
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
      { success: false, error: 'Numeric wallet ID is required' },
      { status: 400 }
    );
  }

  const validated = await validateBody(request, WalletPatchSchema);

  const result = await query(
    `UPDATE skynet.treasury_wallets
        SET label = COALESCE($2, label),
            wallet_type = COALESCE($3, wallet_type),
            outflow_threshold_wei = COALESCE($4, outflow_threshold_wei),
            severity = COALESCE($5, severity),
            is_active = COALESCE($6, is_active),
            owners = CASE WHEN $3::text IS NOT NULL THEN NULL ELSE owners END,
            threshold = CASE WHEN $3::text IS NOT NULL THEN NULL ELSE threshold END,
            modules = CASE WHEN $3::text IS NOT NULL THEN NULL ELSE modules END,
            guard = CASE WHEN $3::text IS NOT NULL THEN NULL ELSE guard END,
            last_error = CASE WHEN $6::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $6::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${TREASURY_WALLET_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.wallet_type ?? null,
      validated.outflow_threshold_xdc != null ? xdcToWei(validated.outflow_threshold_xdc) : null,
      validated.severity ?? null,
      validated.is_active ?? null,
    ]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Wallet not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, data: result.rows[0] });
}

/**
 * DELETE /api/v1/treasury/wallets?id=<id>
 * Remove a wallet from the watchlist. Alerts already fired by it are kept
 * (history).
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
      { success: false, error: 'Numeric wallet ID is required' },
      { status: 400 }
    );
  }

  const result = await query(
    'DELETE FROM skynet.treasury_wallets WHERE id = $1 RETURNING id',
    [id]
  );

  if (result.rows.length === 0) {
    return NextResponse.json(
      { success: false, error: 'Wallet not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: 'Wallet deleted' });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PATCH = withErrorHandling(patchHandler);
export const DELETE = withErrorHandling(deleteHandler);
