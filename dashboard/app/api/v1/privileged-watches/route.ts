import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { eventTopic0 } from '@/lib/keccak256';
import {
  PRIVILEGED_OP_TYPES,
  PRIVILEGED_WATCH_COLUMNS,
} from '@/lib/privileged-ops';
import { z } from 'zod';

/**
 * Issue #745: CRUD for privileged-operation watches on ecosystem contracts.
 * Each watch covers one contract for one op class (proxy_upgrade,
 * owner_change, admin_change, signer_change, param_update); the poller
 * expands the class into its standard event topics. param_update events are
 * contract-specific, so that class requires a custom topic0 or
 * event_signature. All endpoints require authentication — watch definitions
 * reveal which contracts an operator monitors (same posture as
 * /alerts/rules, #186).
 */

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// eth_getLogs filter and the DB CHECK constraint use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

// Canonical ABI signature shape: Name(type,type,...) — no whitespace, no
// arg names. Validated before it is hashed or stored.
const SIGNATURE_RE = /^[A-Za-z_][A-Za-z0-9_]*\(([A-Za-z0-9_()[\],]*)?\)$/;

const WatchCreateSchema = z
  .object({
    address: z
      .string()
      .regex(/^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/, 'Invalid address format'),
    op_type: z.enum(PRIVILEGED_OP_TYPES),
    topic0: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, 'topic0 must be a 0x-prefixed 32-byte hex hash')
      .optional(),
    event_signature: z
      .string()
      .min(3)
      .max(200)
      .regex(SIGNATURE_RE, 'Invalid ABI event signature (e.g. Upgraded(address))')
      .optional(),
    label: z.string().min(1).max(120),
    chain_id: z.number().int().refine((v) => v === 50 || v === 51, {
      message: 'chain_id must be 50 (mainnet) or 51 (apothem)',
    }).default(50),
    severity: z.enum(['critical', 'warning', 'info']).default('critical'),
  })
  .refine((w) => w.op_type !== 'param_update' || w.topic0 || w.event_signature, {
    message: 'param_update watches require topic0 or event_signature (events are contract-specific)',
  });

const WatchPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/privileged-watches
 * List all privileged-operation watches, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${PRIVILEGED_WATCH_COLUMNS} FROM skynet.privileged_op_watches ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/privileged-watches
 * Create a watch. Without topic0/event_signature the watch scans the op
 * class's standard event topics; with one, just that custom event. Duplicate
 * (chain, address, op_type, topic) returns the existing watch with 200
 * instead of erroring.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, WatchCreateSchema);

  const address = normalizeAddress(validated.address);
  const signature = validated.event_signature ?? null;
  const topic0 =
    (validated.topic0 ?? (signature ? eventTopic0(signature) : null))?.toLowerCase() ?? null;

  const result = await query(
    `INSERT INTO skynet.privileged_op_watches
       (address, op_type, topic0, event_signature, label, chain_id, severity)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (chain_id, lower(address), op_type, COALESCE(lower(topic0), ''))
     DO UPDATE SET updated_at = skynet.privileged_op_watches.updated_at
     RETURNING ${PRIVILEGED_WATCH_COLUMNS}, (xmax = 0) AS created`,
    [address, validated.op_type, topic0, signature, validated.label, validated.chain_id, validated.severity]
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
 * PATCH /api/v1/privileged-watches?id=<id>
 * Update label / severity / is_active. Re-activating a watch clears its
 * errored state so the next poll starts clean.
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
    `UPDATE skynet.privileged_op_watches
        SET label = COALESCE($2, label),
            severity = COALESCE($3, severity),
            is_active = COALESCE($4, is_active),
            last_error = CASE WHEN $4::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $4::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${PRIVILEGED_WATCH_COLUMNS}`,
    [id, validated.label ?? null, validated.severity ?? null, validated.is_active ?? null]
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
 * DELETE /api/v1/privileged-watches?id=<id>
 * Remove a watch. Alerts already fired by it are kept (history).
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
    'DELETE FROM skynet.privileged_op_watches WHERE id = $1 RETURNING id',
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
