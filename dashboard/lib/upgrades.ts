import { query, withTransaction } from './db';

export type PlanStatus = 'planned' | 'in_progress' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface ExecutePlanResult {
  ok: boolean;
  message: string;
  planId: number;
  strategy: string;
  totalNodes: number;
  firstBatchSize: number;
  firstBatch: string[];
  pendingNodes: string[];
}

export interface ContinuePlanResult {
  ok: boolean;
  message: string;
  planId: number;
  completed: boolean;
  nextBatchSize?: number;
  nextBatch?: string[];
  remaining?: number;
}

export async function logAudit(
  planId: number,
  action: string,
  actor: string,
  details?: Record<string, unknown>
) {
  try {
    await query(
      `INSERT INTO skynet.upgrade_plan_audit_log (plan_id, action, actor, details)
       VALUES ($1, $2, $3, $4)`,
      [planId, action, actor, details || null]
    );
  } catch (err) {
    console.error('Failed to write audit log:', err);
  }
}

export async function createNotification(
  type: string,
  title: string,
  message: string,
  referenceType?: string,
  referenceId?: number
) {
  try {
    await query(
      `INSERT INTO skynet.notifications (type, title, message, reference_type, reference_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [type, title, message, referenceType || null, referenceId || null]
    );
  } catch (err) {
    console.error('Failed to create notification:', err);
  }
}

export async function executeUpgradePlan(
  planId: number,
  actor: string
): Promise<ExecutePlanResult> {
  const planResult = await query(
    `SELECT id, name, target_version, strategy, node_ids, status
     FROM skynet.upgrade_plans WHERE id = $1`,
    [planId]
  );

  if (planResult.rowCount === 0) {
    throw new Error('Upgrade plan not found');
  }

  const plan = planResult.rows[0];

  if (plan.status !== 'planned') {
    throw new Error(`Plan is already ${plan.status}`);
  }

  const nodeIds: string[] = plan.node_ids || [];
  if (nodeIds.length === 0) {
    throw new Error('Plan has no nodes');
  }

  const nodesResult = await query(
    `SELECT id, name, client_version FROM skynet.nodes WHERE id = ANY($1)`,
    [nodeIds]
  );
  const nodeMap = new Map(nodesResult.rows.map((n) => [n.id, n]));

  let batchSize = nodeIds.length;
  if (plan.strategy === 'canary') {
    batchSize = Math.max(1, Math.min(2, nodeIds.length));
  } else if (plan.strategy === 'rolling') {
    batchSize = 1;
  }

  const firstBatch = nodeIds.slice(0, batchSize);
  const restBatch = nodeIds.slice(batchSize);

  await withTransaction(async (client) => {
    for (const nodeId of nodeIds) {
      const node = nodeMap.get(nodeId);
      await client.query(
        `INSERT INTO skynet.upgrade_plan_node_progress
           (plan_id, node_id, status, previous_version, target_version)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (plan_id, node_id) DO UPDATE SET
           status = EXCLUDED.status,
           previous_version = EXCLUDED.previous_version,
           target_version = EXCLUDED.target_version,
           result = NULL,
           error_message = NULL,
           started_at = NULL,
           completed_at = NULL`,
        [
          planId,
          nodeId,
          firstBatch.includes(nodeId) ? 'in_progress' : 'pending',
          node?.client_version || null,
          plan.target_version,
        ]
      );
    }

    for (const nodeId of firstBatch) {
      await client.query(
        `INSERT INTO skynet.command_queue
           (node_id, command, params, status, source, upgrade_plan_id)
         VALUES ($1, 'upgrade', $2, 'pending', 'upgrade_plan', $3)`,
        [
          nodeId,
          {
            targetVersion: plan.target_version,
            strategy: plan.strategy,
            planId,
          },
          planId,
        ]
      );
    }

    await client.query(
      `UPDATE skynet.upgrade_plans
       SET status = 'in_progress', started_at = NOW(), paused_at = NULL, cancelled_at = NULL
       WHERE id = $1`,
      [planId]
    );
  });

  await logAudit(planId, 'execute', actor, {
    strategy: plan.strategy,
    totalNodes: nodeIds.length,
    firstBatchSize: firstBatch.length,
  });

  await createNotification(
    'upgrade_started',
    `Upgrade started: ${plan.name}`,
    `Plan ${plan.name} is now in progress (${nodeIds.length} nodes, ${plan.strategy}).`,
    'upgrade_plan',
    planId
  );

  return {
    ok: true,
    message: `Upgrade plan ${plan.name} started`,
    planId,
    strategy: plan.strategy,
    totalNodes: nodeIds.length,
    firstBatchSize: firstBatch.length,
    firstBatch,
    pendingNodes: restBatch,
  };
}

export async function continueUpgradePlan(
  planId: number,
  actor: string
): Promise<ContinuePlanResult> {
  const planResult = await query(
    `SELECT id, name, target_version, strategy, node_ids, status
     FROM skynet.upgrade_plans WHERE id = $1`,
    [planId]
  );

  if (planResult.rowCount === 0) {
    throw new Error('Upgrade plan not found');
  }

  const plan = planResult.rows[0];

  if (plan.status !== 'in_progress') {
    throw new Error(`Plan is ${plan.status}, cannot continue`);
  }

  const pendingResult = await query(
    `SELECT p.node_id, n.client_version
     FROM skynet.upgrade_plan_node_progress p
     JOIN skynet.nodes n ON n.id = p.node_id
     WHERE p.plan_id = $1 AND p.status = 'pending'
     ORDER BY n.name ASC`,
    [planId]
  );

  const pendingNodes = pendingResult.rows;

  if (pendingNodes.length === 0) {
    await query(
      `UPDATE skynet.upgrade_plans
       SET status = 'completed', completed_at = NOW()
       WHERE id = $1`,
      [planId]
    );

    await logAudit(planId, 'complete', actor, { reason: 'no_pending_nodes' });
    await createNotification(
      'upgrade_completed',
      `Upgrade completed: ${plan.name}`,
      `Plan ${plan.name} finished successfully.`,
      'upgrade_plan',
      planId
    );

    return {
      ok: true,
      message: 'All nodes upgraded; plan marked completed',
      planId,
      completed: true,
    };
  }

  let batchSize = pendingNodes.length;
  if (plan.strategy === 'canary') {
    batchSize = Math.max(1, Math.min(2, pendingNodes.length));
  } else if (plan.strategy === 'rolling') {
    batchSize = 1;
  }

  const nextBatch = pendingNodes.slice(0, batchSize);

  await withTransaction(async (client) => {
    for (const node of nextBatch) {
      await client.query(
        `UPDATE skynet.upgrade_plan_node_progress
         SET status = 'in_progress', started_at = NOW()
         WHERE plan_id = $1 AND node_id = $2`,
        [planId, node.node_id]
      );

      await client.query(
        `INSERT INTO skynet.command_queue
           (node_id, command, params, status, source, upgrade_plan_id)
         VALUES ($1, 'upgrade', $2, 'pending', 'upgrade_plan', $3)`,
        [
          node.node_id,
          {
            targetVersion: plan.target_version,
            strategy: plan.strategy,
            planId,
          },
          planId,
        ]
      );
    }
  });

  await logAudit(planId, 'continue', actor, {
    nextBatchSize: nextBatch.length,
    remaining: pendingNodes.length - nextBatch.length,
  });

  return {
    ok: true,
    message: `Continued upgrade plan ${plan.name}`,
    planId,
    completed: false,
    nextBatchSize: nextBatch.length,
    nextBatch: nextBatch.map((n) => n.node_id),
    remaining: pendingNodes.length - nextBatch.length,
  };
}

export async function pauseUpgradePlan(planId: number, actor: string) {
  const result = await query(
    `UPDATE skynet.upgrade_plans
     SET status = 'paused', paused_at = NOW()
     WHERE id = $1 AND status = 'in_progress'
     RETURNING *`,
    [planId]
  );

  if (result.rowCount === 0) {
    throw new Error('Plan is not in_progress');
  }

  await logAudit(planId, 'pause', actor, {});
  await createNotification(
    'upgrade_paused',
    `Upgrade paused: ${result.rows[0].name}`,
    `Plan ${result.rows[0].name} was paused. No new batches will start until resumed.`,
    'upgrade_plan',
    planId
  );

  return { ok: true, plan: result.rows[0] };
}

export async function resumeUpgradePlan(planId: number, actor: string) {
  const result = await query(
    `UPDATE skynet.upgrade_plans
     SET status = 'in_progress', paused_at = NULL
     WHERE id = $1 AND status = 'paused'
     RETURNING *`,
    [planId]
  );

  if (result.rowCount === 0) {
    throw new Error('Plan is not paused');
  }

  await logAudit(planId, 'resume', actor, {});
  await createNotification(
    'upgrade_resumed',
    `Upgrade resumed: ${result.rows[0].name}`,
    `Plan ${result.rows[0].name} was resumed.`,
    'upgrade_plan',
    planId
  );

  return { ok: true, plan: result.rows[0] };
}

export async function cancelUpgradePlan(planId: number, actor: string) {
  const planResult = await query(
    `SELECT id, name, status FROM skynet.upgrade_plans WHERE id = $1`,
    [planId]
  );

  if (planResult.rowCount === 0) {
    throw new Error('Upgrade plan not found');
  }

  const plan = planResult.rows[0];
  if (plan.status === 'completed' || plan.status === 'cancelled') {
    throw new Error(`Plan is already ${plan.status}`);
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE skynet.upgrade_plan_node_progress
       SET status = 'skipped', completed_at = NOW()
       WHERE plan_id = $1 AND status IN ('pending', 'in_progress')`,
      [planId]
    );

    await client.query(
      `UPDATE skynet.command_queue
       SET status = 'failed', completed_at = NOW(), error_message = 'Plan cancelled by user'
       WHERE upgrade_plan_id = $1 AND status IN ('pending', 'sent')`,
      [planId]
    );

    await client.query(
      `UPDATE skynet.upgrade_plans
       SET status = 'cancelled', cancelled_at = NOW(), completed_at = NOW()
       WHERE id = $1`,
      [planId]
    );
  });

  await logAudit(planId, 'cancel', actor, { previousStatus: plan.status });
  await createNotification(
    'upgrade_cancelled',
    `Upgrade cancelled: ${plan.name}`,
    `Plan ${plan.name} was cancelled. Pending and in-progress nodes were skipped.`,
    'upgrade_plan',
    planId
  );

  return { ok: true, planId };
}

export async function finalizeUpgradePlan(
  planId: number,
  finalStatus: 'completed' | 'failed',
  actor: string
) {
  const planResult = await query(
    `SELECT id, name, status FROM skynet.upgrade_plans WHERE id = $1`,
    [planId]
  );

  if (planResult.rowCount === 0) return;
  const plan = planResult.rows[0];
  if (plan.status !== 'in_progress') return;

  await query(
    `UPDATE skynet.upgrade_plans
     SET status = $2, completed_at = NOW()
     WHERE id = $1`,
    [planId, finalStatus]
  );

  await logAudit(planId, finalStatus, actor, { reason: 'all_nodes_terminal' });
  await createNotification(
    finalStatus === 'completed' ? 'upgrade_completed' : 'upgrade_failed',
    `Upgrade ${finalStatus}: ${plan.name}`,
    `Plan ${plan.name} finished with status ${finalStatus}.`,
    'upgrade_plan',
    planId
  );
}
