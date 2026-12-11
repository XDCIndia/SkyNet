/**
 * Issue #707: single relayer workflow — fetch with its recent execution
 * history, and update the operator-controlled knobs (enable/disable,
 * dry_run/live, cooldown, trigger filters). The encoded action itself
 * (action/target/params) is immutable after creation: changing what a
 * workflow does on-chain means registering a new workflow, so the audit
 * trail never has rows whose calldata no longer matches the definition.
 *
 * GET   /api/v1/relayer-workflows/[id]
 * PATCH /api/v1/relayer-workflows/[id]
 */

import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll, queryOne } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { RELAYER_WORKFLOW_COLUMNS } from '@/lib/relayer-workflows';
import { z } from 'zod';

const RULE_TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;

const WorkflowPatchSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    trigger_rule_types: z.array(z.string().regex(RULE_TYPE_RE)).max(32).optional(),
    min_severity: z.enum(['info', 'warning', 'critical']).optional(),
    mode: z.enum(['dry_run', 'live']).optional(),
    relayer_url: z.string().url().nullish(),
    cooldown_minutes: z.number().int().min(0).max(7 * 24 * 60).optional(),
    notes: z.string().max(2000).nullish(),
  })
  .strict();

type RouteContext = { params: Promise<{ id: string }> };

async function loadId(context: RouteContext): Promise<number | null> {
  const { id } = await context.params;
  return /^\d+$/.test(id) ? Number(id) : null;
}

/**
 * GET /api/v1/relayer-workflows/[id]
 * The workflow plus its 50 most recent executions (newest first).
 */
async function getHandler(request: NextRequest, context: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const id = await loadId(context);
  if (id == null) {
    return NextResponse.json(
      { success: false, error: 'Numeric workflow ID is required' },
      { status: 400 }
    );
  }

  const workflow = await queryOne(
    `SELECT ${RELAYER_WORKFLOW_COLUMNS} FROM skynet.relayer_workflows WHERE id = $1`,
    [id]
  );
  if (!workflow) {
    return NextResponse.json({ success: false, error: 'Workflow not found' }, { status: 404 });
  }

  const executions = await queryAll(
    `SELECT id, workflow_id, alert_id, trigger_source, action, chain_id,
            target_address, calldata, mode, status, tx_hash, revert_reason,
            relayer_response, error, created_at, completed_at
       FROM skynet.relayer_workflow_executions
      WHERE workflow_id = $1
      ORDER BY created_at DESC
      LIMIT 50`,
    [id]
  );

  return NextResponse.json({ success: true, data: { workflow, executions } });
}

/**
 * PATCH /api/v1/relayer-workflows/[id]
 * Update operator-controlled fields. Switching to live mode requires a
 * relayer_url (set on the row or in this patch).
 */
async function patchHandler(request: NextRequest, context: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = await loadId(context);
  if (id == null) {
    return NextResponse.json(
      { success: false, error: 'Numeric workflow ID is required' },
      { status: 400 }
    );
  }

  const validated = await validateBody(request, WorkflowPatchSchema);

  const existing = await queryOne(
    `SELECT ${RELAYER_WORKFLOW_COLUMNS} FROM skynet.relayer_workflows WHERE id = $1`,
    [id]
  );
  if (!existing) {
    return NextResponse.json({ success: false, error: 'Workflow not found' }, { status: 404 });
  }

  const mode = validated.mode ?? existing.mode;
  const relayerUrl =
    validated.relayer_url !== undefined ? validated.relayer_url : existing.relayer_url;
  if (mode === 'live' && !relayerUrl) {
    return NextResponse.json(
      { success: false, error: 'live mode requires relayer_url' },
      { status: 400 }
    );
  }

  const result = await query(
    `UPDATE skynet.relayer_workflows
        SET name = $2,
            enabled = $3,
            trigger_rule_types = $4,
            min_severity = $5,
            mode = $6,
            relayer_url = $7,
            cooldown_minutes = $8,
            notes = $9,
            updated_at = NOW()
      WHERE id = $1
      RETURNING ${RELAYER_WORKFLOW_COLUMNS}`,
    [
      id,
      validated.name ?? existing.name,
      validated.enabled ?? existing.enabled,
      validated.trigger_rule_types ?? existing.trigger_rule_types,
      validated.min_severity ?? existing.min_severity,
      mode,
      relayerUrl,
      validated.cooldown_minutes ?? existing.cooldown_minutes,
      validated.notes !== undefined ? validated.notes : existing.notes,
    ]
  );

  return NextResponse.json({ success: true, data: result.rows[0] });
}

const wrappedGet = withErrorHandling(getHandler);
export const GET = (request: NextRequest, context: RouteContext) =>
  wrappedGet(request, context);

const wrappedPatch = withErrorHandling(patchHandler);
export const PATCH = (request: NextRequest, context: RouteContext) =>
  wrappedPatch(request, context);
