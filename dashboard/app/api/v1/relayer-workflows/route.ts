/**
 * Issue #707: CRUD for relayer workflows — alert-triggered on-chain response
 * actions. A workflow binds an alert trigger (rule types + minimum severity)
 * to an encoded security-response action; when a matching alert fires the
 * engine executes the workflow (dry-run eth_call simulation by default;
 * live mode dispatches to an HMAC-signed relayer service).
 *
 * All endpoints require authentication: workflow definitions reveal the
 * contracts and relayer addresses an operator would touch in an incident
 * (same posture as /api/v1/security-drills, #742).
 *
 * XDC-prefixed addresses are accepted and stored in 0x form. Workflows are
 * created disabled — enabling and switching to live mode are deliberate
 * operator actions (PATCH /api/v1/relayer-workflows/[id]).
 */

import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  RELAYER_ACTIONS,
  RELAYER_WORKFLOW_COLUMNS,
  type RelayerAction,
} from '@/lib/relayer-workflows';
import { encodeDrillCalldata } from '@/lib/security-drills';
import { z } from 'zod';

// XDC-prefixed addresses are the same 20 bytes with an "xdc" prefix; the
// DB CHECK constraints and RPC calls use the 0x form.
function normalizeAddress(addr: string): string {
  return addr.toLowerCase().startsWith('xdc') ? `0x${addr.slice(3)}` : addr;
}

const ADDRESS_RE = /^xdc[a-fA-F0-9]{40}$|^0x[a-fA-F0-9]{40}$/;
const RULE_TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;

const WorkflowCreateSchema = z
  .object({
    name: z.string().min(1).max(120),
    trigger_rule_types: z.array(z.string().regex(RULE_TYPE_RE)).max(32).default([]),
    min_severity: z.enum(['info', 'warning', 'critical']).default('critical'),
    action: z.enum(RELAYER_ACTIONS as [RelayerAction, ...RelayerAction[]]),
    chain_id: z.number().int().min(1).default(50),
    target_address: z.string().regex(ADDRESS_RE, 'Invalid target address'),
    actor_address: z.string().regex(ADDRESS_RE, 'Invalid actor (relayer) address'),
    param_address: z.string().regex(ADDRESS_RE, 'Invalid param address').nullish(),
    param_role: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/, 'Invalid role (0x + 64 hex chars)')
      .nullish(),
    mode: z.enum(['dry_run', 'live']).default('dry_run'),
    relayer_url: z.string().url().nullish(),
    cooldown_minutes: z.number().int().min(0).max(7 * 24 * 60).default(60),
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
    if (d.mode === 'live' && !d.relayer_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'live mode requires relayer_url',
        path: ['relayer_url'],
      });
    }
  });

/**
 * GET /api/v1/relayer-workflows
 * List all workflows, newest first.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const rows = await queryAll(
    `SELECT ${RELAYER_WORKFLOW_COLUMNS} FROM skynet.relayer_workflows ORDER BY created_at DESC LIMIT 500`
  );

  return NextResponse.json({ success: true, data: rows });
}

/**
 * POST /api/v1/relayer-workflows
 * Register a workflow. The row starts disabled — nothing triggers until an
 * operator explicitly enables it via PATCH /api/v1/relayer-workflows/[id].
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, WorkflowCreateSchema);

  const result = await query(
    `INSERT INTO skynet.relayer_workflows
       (name, trigger_rule_types, min_severity, action, chain_id,
        target_address, actor_address, param_address, param_role, mode,
        relayer_url, cooldown_minutes, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING ${RELAYER_WORKFLOW_COLUMNS}`,
    [
      validated.name,
      validated.trigger_rule_types,
      validated.min_severity,
      validated.action,
      validated.chain_id,
      normalizeAddress(validated.target_address),
      normalizeAddress(validated.actor_address),
      validated.param_address ? normalizeAddress(validated.param_address) : null,
      validated.param_role ?? null,
      validated.mode,
      validated.relayer_url ?? null,
      validated.cooldown_minutes,
      validated.notes ?? null,
    ]
  );

  return NextResponse.json({ success: true, data: result.rows[0] }, { status: 201 });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
