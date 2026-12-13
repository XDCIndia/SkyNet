/**
 * Issue #742: CRUD for security-response drills — the registry of relayer
 * actions (pause/unpause, blacklist, grant/revoke role) rehearsed on a
 * fork/testnet before being executed on mainnet. All endpoints require
 * authentication: drill definitions reveal the contracts and relayer
 * addresses an operator would touch in an incident (same posture as
 * /api/v1/treasury/wallets, #758).
 *
 * XDC-prefixed addresses are accepted and stored in 0x form. Executing a
 * drill lives in /api/v1/security-drills/[id]/run.
 */

import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  DRILL_ACTIONS,
  SECURITY_DRILL_COLUMNS,
  encodeDrillCalldata,
  type DrillAction,
} from '@/lib/security-drills';
import { z } from 'zod';

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// DB CHECK constraints and RPC calls use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

const ADDRESS_RE = /^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/;

const DrillCreateSchema = z
  .object({
    name: z.string().min(1).max(120),
    action: z.enum(DRILL_ACTIONS as [DrillAction, ...DrillAction[]]),
    chain_id: z.number().int().min(1).default(50),
    target_address: z.string().regex(ADDRESS_RE, 'Invalid target address'),
    actor_address: z.string().regex(ADDRESS_RE, 'Invalid actor (relayer) address'),
    param_address: z.string().regex(ADDRESS_RE, 'Invalid param address').nullish(),
    param_role: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/, 'Invalid role (0x + 64 hex chars)')
      .nullish(),
    rehearsal_rpc_url: z.string().url().nullish(),
    notes: z.string().max(2000).nullish(),
  })
  .superRefine((d, ctx) => {
    // Fail fast at the API boundary with the same checks the encoder applies
    // to stored rows.
    try {
      encodeDrillCalldata(d.action, {
        address: d.param_address ? normalizeAddress(d.param_address) : null,
        role: d.param_role ?? null,
      });
    } catch (err: any) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err.message });
    }
  });

/**
 * GET /api/v1/security-drills
 * List all drills with their latest rehearsal outcome, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const rows = await queryAll(
    `SELECT ${SECURITY_DRILL_COLUMNS} FROM skynet.security_response_drills ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/security-drills
 * Register a drill. The row starts 'pending' — nothing is simulated until an
 * operator explicitly runs it via /api/v1/security-drills/[id]/run.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, DrillCreateSchema);

  const result = await query(
    `INSERT INTO skynet.security_response_drills
       (name, action, chain_id, target_address, actor_address, param_address,
        param_role, rehearsal_rpc_url, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${SECURITY_DRILL_COLUMNS}`,
    [
      validated.name,
      validated.action,
      validated.chain_id,
      normalizeAddress(validated.target_address),
      normalizeAddress(validated.actor_address),
      validated.param_address ? normalizeAddress(validated.param_address) : null,
      validated.param_role ?? null,
      validated.rehearsal_rpc_url ?? null,
      validated.notes ?? null,
    ]
  );

  return NextResponse.json({ success: true, data: result.rows[0] }, { status: 201 });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
