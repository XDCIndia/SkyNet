import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { MULTISIG_WATCH_COLUMNS } from '@/lib/multisig-liveness';
import { z } from 'zod';

/**
 * Issue #760: CRUD for watched multisigs (Safes). Each watch polls one Safe
 * for queued transactions (ApproveHash without execution) and signer
 * liveness; the poller fires 'multisig_stale_tx' / 'signer_inactive' alerts
 * past the per-watch thresholds. All endpoints require authentication —
 * watch definitions reveal which safes an operator monitors (same posture
 * as /privileged-watches, #745).
 */

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// eth_getLogs filter and the DB CHECK constraint use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

const ADDRESS_RE = /^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/;

const WatchCreateSchema = z.object({
  safe_address: z.string().regex(ADDRESS_RE, 'Invalid address format'),
  label: z.string().min(1).max(120),
  chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
    message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
  }).default(50),
  // ≥ 1 h — sub-hourly staleness pages on routine Safe operations.
  stale_after_seconds: z.number().int().min(3600).default(259200),
  // ≥ 1 day — signer liveness is a slow signal.
  signer_inactive_after_seconds: z.number().int().min(86400).default(2592000),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
});

const WatchPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    stale_after_seconds: z.number().int().min(3600).optional(),
    signer_inactive_after_seconds: z.number().int().min(86400).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/multisig-watches
 * List all watched multisigs, newest first. With ?id=<id>, returns that
 * watch plus its tracked queue (multisig_queued_txs) and signer registry
 * (multisig_signers).
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (id != null) {
    if (!/^\d+$/.test(id)) {
      return NextResponse.json(
        { success: false, error: 'Numeric watch ID is required' },
        { status: 400 }
      );
    }
    const watch = await query(
      `SELECT ${MULTISIG_WATCH_COLUMNS} FROM skynet.multisig_watches WHERE id = $1`,
      [id]
    );
    if (watch.rows.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Watch not found' },
        { status: 404 }
      );
    }
    const [queue, signers] = await Promise.all([
      queryAll(
        `SELECT id, safe_tx_hash, first_seen_at, last_approval_at, executed_at, stale_alerted_at
           FROM skynet.multisig_queued_txs
          WHERE watch_id = $1
          ORDER BY first_seen_at DESC
          LIMIT 500`,
        [id]
      ),
      queryAll(
        `SELECT id, signer_address, first_seen_at, last_active_at, inactive_alerted_at
           FROM skynet.multisig_signers
          WHERE watch_id = $1
          ORDER BY signer_address`,
        [id]
      ),
    ]);
    return NextResponse.json({
      success: true,
      data: { watch: watch.rows[0], queue, signers },
    });
  }

  const rows = await queryAll(
    `SELECT ${MULTISIG_WATCH_COLUMNS} FROM skynet.multisig_watches ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/multisig-watches
 * Create a watch. Duplicate (chain_id, safe_address) returns the existing
 * watch with 200 instead of erroring.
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
    `INSERT INTO skynet.multisig_watches
       (safe_address, label, chain_id, stale_after_seconds, signer_inactive_after_seconds, severity)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (chain_id, lower(safe_address))
     DO UPDATE SET updated_at = skynet.multisig_watches.updated_at
     RETURNING ${MULTISIG_WATCH_COLUMNS}, (xmax = 0) AS created`,
    [
      normalizeAddress(validated.safe_address),
      validated.label,
      validated.chain_id,
      validated.stale_after_seconds,
      validated.signer_inactive_after_seconds,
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
 * PATCH /api/v1/multisig-watches?id=<id>
 * Update label / severity / thresholds / is_active. Re-activating a watch
 * clears its errored state so the next poll starts clean.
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
    `UPDATE skynet.multisig_watches
        SET label = COALESCE($2, label),
            severity = COALESCE($3, severity),
            stale_after_seconds = COALESCE($4, stale_after_seconds),
            signer_inactive_after_seconds = COALESCE($5, signer_inactive_after_seconds),
            is_active = COALESCE($6, is_active),
            last_error = CASE WHEN $6::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $6::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${MULTISIG_WATCH_COLUMNS}`,
    [
      id,
      validated.label ?? null,
      validated.severity ?? null,
      validated.stale_after_seconds ?? null,
      validated.signer_inactive_after_seconds ?? null,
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
 * DELETE /api/v1/multisig-watches?id=<id>
 * Remove a watch; its queue/signer rows cascade. Alerts already fired by it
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
    'DELETE FROM skynet.multisig_watches WHERE id = $1 RETURNING id',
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
