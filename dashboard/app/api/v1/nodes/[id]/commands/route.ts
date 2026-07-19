import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, badRequestResponse, notFoundResponse } from '@/lib/auth';
import { finalizeUpgradePlan } from '@/lib/upgrades';
import { z } from 'zod';

const VALID_COMMANDS = ['restart', 'update', 'upgrade', 'add_peers', 'remove_peers', 'run_diagnostic'] as const;

const CommandBodySchema = z.object({
  command: z.enum(VALID_COMMANDS),
  params: z.record(z.unknown()).optional(),
});

/**
 * GET /api/v1/nodes/[id]/commands
 * Check if there are pending commands for this node
 * Node picks up commands on next heartbeat
 * Auth: Bearer API key
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }

    const { id } = await params;

    // Verify node ownership (if using node-specific key)
    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    // Get pending commands
    const result = await query(
      `SELECT id, command, params, status, created_at
       FROM skynet.command_queue
       WHERE node_id = $1 AND status = 'pending'
       ORDER BY created_at ASC`,
      [id]
    );

    return NextResponse.json({
      nodeId: id,
      pendingCount: result.rowCount,
      commands: result.rows,
    });
  } catch (error: any) {
    console.error('Error fetching commands:', error);
    
    return NextResponse.json(
      { error: 'Failed to fetch commands', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/v1/nodes/[id]/commands
 * Queue a command (from dashboard UI or external tools)
 * Commands: restart, update, add_peers, remove_peers, run_diagnostic
 * Auth: Bearer API key
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }

    const { id } = await params;

    // Verify node exists
    const nodeResult = await query(
      `SELECT id FROM skynet.nodes WHERE id = $1`,
      [id]
    );

    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    const body = await request.json();
    const validation = CommandBodySchema.safeParse(body);
    if (!validation.success) {
      return badRequestResponse(`Validation failed: ${validation.error.errors.map(e => e.message).join(', ')}`);
    }
    const { command, params: commandParams } = validation.data;

    // Queue the command
    const result = await query(
      `INSERT INTO skynet.command_queue 
       (node_id, command, params, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING *`,
      [id, command, commandParams || {}]
    );

    return NextResponse.json({
      ok: true,
      command: {
        id: result.rows[0].id,
        command: result.rows[0].command,
        params: result.rows[0].params,
        status: result.rows[0].status,
        createdAt: result.rows[0].created_at,
      },
      message: `Command '${command}' queued for node`,
    }, { status: 201 });
  } catch (error: any) {
    console.error('Error queuing command:', error);
    
    return NextResponse.json(
      { error: 'Failed to queue command', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

const UpdateCommandSchema = z.object({
  commandId: z.number(),
  status: z.enum(['sent', 'completed', 'failed']),
  result: z.record(z.unknown()).optional(),
  errorMessage: z.string().optional(),
});

/**
 * PATCH /api/v1/nodes/[id]/commands
 * Agent reports command status update (ack, completed, failed)
 * Auth: Bearer API key
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }

    const { id } = await params;

    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    const body = await request.json();
    const validation = UpdateCommandSchema.safeParse(body);
    if (!validation.success) {
      return badRequestResponse(`Validation failed: ${validation.error.errors.map(e => e.message).join(', ')}`);
    }

    const { commandId, status, result, errorMessage } = validation.data;

    const updateFields: string[] = ['status = $3'];
    const paramsArr: (string | number | object | null)[] = [commandId, id, status];

    if (status === 'sent') {
      paramsArr.push('now()');
      updateFields.push(`sent_at = $${paramsArr.length}`);
      paramsArr.push(auth.nodeId || 'master-key');
      updateFields.push(`acknowledged_by = $${paramsArr.length}`);
      paramsArr.push('now()');
      updateFields.push(`acknowledged_at = $${paramsArr.length}`);
    }

    if (status === 'completed' || status === 'failed') {
      paramsArr.push('now()');
      updateFields.push(`completed_at = $${paramsArr.length}`);
      paramsArr.push(result || {});
      updateFields.push(`result = $${paramsArr.length}`);
      if (errorMessage) {
        paramsArr.push(errorMessage);
        updateFields.push(`error_message = $${paramsArr.length}`);
      }
    }

    const updateResult = await query(
      `UPDATE skynet.command_queue
       SET ${updateFields.join(', ')}
       WHERE id = $1 AND node_id = $2
       RETURNING *`,
      paramsArr
    );

    if (updateResult.rowCount === 0) {
      return notFoundResponse('Command');
    }

    const updated = updateResult.rows[0];

    // Mirror completion/failure into upgrade_plan_node_progress if linked
    if (updated.upgrade_plan_id && updated.command === 'upgrade') {
      const progressStatus = status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'in_progress';
      const progressFields: string[] = ['status = $3'];
      const progressParams: (string | number | object | null)[] = [updated.upgrade_plan_id, id, progressStatus];

      if (progressStatus === 'in_progress') {
        progressParams.push('now()');
        progressFields.push(`started_at = $${progressParams.length}`);
      }

      if (progressStatus === 'completed' || progressStatus === 'failed') {
        progressParams.push('now()');
        progressFields.push(`completed_at = $${progressParams.length}`);
        progressParams.push(result || {});
        progressFields.push(`result = $${progressParams.length}`);
      }

      if (errorMessage) {
        progressParams.push(errorMessage);
        progressFields.push(`error_message = $${progressParams.length}`);
      }

      await query(
        `UPDATE skynet.upgrade_plan_node_progress
         SET ${progressFields.join(', ')}
         WHERE plan_id = $1 AND node_id = $2`,
        progressParams
      );

      // If all nodes in the plan are now completed or failed, mark plan completed/failed
      if (progressStatus === 'completed' || progressStatus === 'failed') {
        const summaryResult = await query(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'completed') AS completed,
             COUNT(*) FILTER (WHERE status = 'failed') AS failed,
             COUNT(*) AS total
           FROM skynet.upgrade_plan_node_progress
           WHERE plan_id = $1`,
          [updated.upgrade_plan_id]
        );
        const summary = summaryResult.rows[0];

        if (summary && Number(summary.completed) + Number(summary.failed) === Number(summary.total)) {
          const planStatus = Number(summary.failed) > 0 ? 'failed' : 'completed';
          await finalizeUpgradePlan(updated.upgrade_plan_id, planStatus, auth.nodeId || 'master-key');
        }
      }
    }

    return NextResponse.json({
      ok: true,
      command: {
        id: updated.id,
        status: updated.status,
        result: updated.result,
        completedAt: updated.completed_at,
      },
    });
  } catch (error: any) {
    console.error('Error updating command:', error);

    return NextResponse.json(
      { error: 'Failed to update command', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
