import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { EXCHANGE_WALLET_COLUMNS } from '@/lib/exchange-flows';
import { z } from 'zod';

/**
 * Issue #676: CRUD for the exchange-wallet watchlist — labeled exchange
 * hot/cold wallets monitored for reserve drops (balance snapshots +
 * reserve_drop_threshold_pct) and whale flows (transfers at/above
 * whale_threshold_wei). All endpoints require authentication — watch
 * definitions reveal which wallets an operator monitors (same posture as
 * /api/v1/treasury/wallets, #758).
 *
 * whale_threshold_xdc is accepted in XDC for operator convenience and
 * stored as wei; 0 = use the chain-wide default threshold.
 * reserve_drop_threshold_pct is 0-100; 0 disables reserve-drop alerting.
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
  exchange: z.string().min(1).max(60),
  chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  reserve_drop_threshold_pct: z.number().min(0).max(100).default(0),
  whale_threshold_xdc: z.number().min(0).max(1e12).default(0),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
});

const WalletPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    exchange: z.string().min(1).max(60).optional(),
    reserve_drop_threshold_pct: z.number().min(0).max(100).optional(),
    whale_threshold_xdc: z.number().min(0).max(1e12).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/exchange-flows/wallets
 * List all watched exchange wallets, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${EXCHANGE_WALLET_COLUMNS} FROM skynet.exchange_wallets ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/exchange-flows/wallets
 * Add an exchange wallet to the watchlist. Duplicate (chain, address)
 * returns the existing wallet with 200 instead of erroring.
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
    `INSERT INTO skynet.exchange_wallets
       (address, label, exchange, chain_id, reserve_drop_threshold_pct,
        whale_threshold_wei, severity)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (chain_id, lower(address))
     DO UPDATE SET updated_at = skynet.exchange_wallets.updated_at
     RETURNING ${EXCHANGE_WALLET_COLUMNS}, (xmax = 0) AS created`,
    [
      normalizeAddress(validated.address),
      validated.label,
      validated.exchange,
      validated.chain_id,
      validated.reserve_drop_threshold_pct,
      xdcToWei(validated.whale_threshold_xdc),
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
 * PATCH /api/v1/exchange-flows/wallets?id=<id>
 * Update label / exchange / thresholds / severity / is_active.
 * Re-activating a wallet clears its errored state so the next poll starts
 * clean.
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
    `UPDATE skynet.exchange_wallets
        SET label = COALESCE($2, label),
            exchange = COALESCE($3, exchange),
            reserve_drop_threshold_pct = COALESCE($4, reserve_drop_threshold_pct),
            whale_threshold_wei = COALESCE($5, whale_threshold_wei),
            severity = COALESCE($6, severity),
            is_active = COALESCE($7, is_active),
            last_error = CASE WHEN $7::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $7::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${EXCHANGE_WALLET_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.exchange ?? null,
      validated.reserve_drop_threshold_pct ?? null,
      validated.whale_threshold_xdc != null ? xdcToWei(validated.whale_threshold_xdc) : null,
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
 * DELETE /api/v1/exchange-flows/wallets?id=<id>
 * Remove an exchange wallet from the watchlist. Its reserve snapshots are
 * cascade-deleted; whale-flow events already recorded keep their history
 * with exchange_wallet_id set to NULL. Alerts already fired are kept.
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
    'DELETE FROM skynet.exchange_wallets WHERE id = $1 RETURNING id',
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
