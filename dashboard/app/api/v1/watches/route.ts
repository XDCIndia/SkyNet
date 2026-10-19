import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { eventTopic0 } from '@/lib/keccak256';
import { WATCH_COLUMNS, rpcUrlForChain } from '@/lib/contract-watches';
import { DEFAULT_CHAIN_ID } from '@/lib/chains';
import { z } from 'zod';

/**
 * Issue #505: CRUD for contract event watches (Tenderly-style alerting).
 * All endpoints require authentication — watch definitions reveal which
 * contracts an operator monitors (same posture as /alerts/rules, #186).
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
    topic0: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, 'topic0 must be a 0x-prefixed 32-byte hex hash')
      .optional(),
    event_signature: z
      .string()
      .min(3)
      .max(200)
      .regex(SIGNATURE_RE, 'Invalid ABI event signature (e.g. Transfer(address,address,uint256))')
      .optional(),
    label: z.string().min(1).max(120),
    // #495: no hardcoded chain allowlist — any chain with an env-configured
    // RPC endpoint (per the lib/chains registry) can carry a watch.
    chain_id: z.number().int().positive().refine((v) => rpcUrlForChain(v) !== null, {
      message: 'chain_id must reference a chain with a configured RPC endpoint',
    }).default(DEFAULT_CHAIN_ID),
    severity: z.enum(['critical', 'warning', 'info']).default('warning'),
  })
  .refine((w) => w.topic0 || w.event_signature, {
    message: 'Provide either topic0 or event_signature',
  });

const WatchPatchSchema = z
  .object({
    label: z.string().min(1).max(120).optional(),
    severity: z.enum(['critical', 'warning', 'info']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });

/**
 * GET /api/v1/watches
 * List all contract watches, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const rows = await queryAll(
    `SELECT ${WATCH_COLUMNS} FROM skynet.contract_watches ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/watches
 * Create a watch. Accepts either a raw topic0 or an ABI event signature
 * (hashed server-side into topic0). Duplicate (chain, address, topic0)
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

  const address = normalizeAddress(validated.address);
  const signature = validated.event_signature ?? null;
  const topic0 = (validated.topic0 ?? eventTopic0(signature!)).toLowerCase();

  const result = await query(
    `INSERT INTO skynet.contract_watches
       (address, topic0, event_signature, label, chain_id, severity)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (chain_id, lower(address), lower(topic0))
     DO UPDATE SET updated_at = skynet.contract_watches.updated_at
     RETURNING ${WATCH_COLUMNS}, (xmax = 0) AS created`,
    [address, topic0, signature, validated.label, validated.chain_id, validated.severity]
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
 * PATCH /api/v1/watches?id=<id>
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
    `UPDATE skynet.contract_watches
        SET label = COALESCE($2, label),
            severity = COALESCE($3, severity),
            is_active = COALESCE($4, is_active),
            last_error = CASE WHEN $4::boolean IS TRUE THEN NULL ELSE last_error END,
            consecutive_failures = CASE WHEN $4::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${WATCH_COLUMNS}`,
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
 * DELETE /api/v1/watches?id=<id>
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
    'DELETE FROM skynet.contract_watches WHERE id = $1 RETURNING id',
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
