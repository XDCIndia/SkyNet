import { NextRequest, NextResponse } from 'next/server';
import { queryAll, withTransaction } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { z } from 'zod';
import {
  COMPOSITE_GROUP_BY_KEYS,
  validateCompositeExpression,
} from '@/lib/alert-expressions';
import { isHttpUrl } from '@/lib/alert-runbooks';

// Query params schema
const AlertRulesQuerySchema = z.object({
  nodeId: z.string().uuid().optional(),
  isActive: z.coerce.boolean().optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
});

// #640 composite expression: validated by the pure tree validator
// (depth/leaf caps, sample-based leaf types only).
const CompositeExpressionSchema = z.custom<unknown>(
  (v) => validateCompositeExpression(v).valid,
  (v) => ({ message: validateCompositeExpression(v).error || 'Invalid composite expression' })
);

// Alert rule schema
const AlertRuleSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  nodeId: z.string().uuid().optional(),
  conditionType: z.enum(['node_offline', 'sync_behind', 'disk_usage', 'peer_count', 'cpu_usage', 'memory_usage', 'stale_client_version', 'stall_risk', 'composite',
    // #1140 / #1162 / #1169 consensus-event rules (evaluated by the ConsensusAlerts job)
    'penalty_applied', 'round_timeout_rate', 'quorum_margin', 'gap_block_streak',
    'chain_tip_stale', 'missed_seal_rate', 'missed_seal_streak',
    // #1149 node clock skew (median heartbeat offset, ms)
    'clock_skew',
    // #1150 node client N releases behind the latest release
    'client_outdated',
  ]),
  thresholdValue: z.number().positive(),
  durationMinutes: z.number().int().min(1).max(1440).default(5),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
  isActive: z.boolean().default(true),
  channelIds: z.array(z.string().uuid()).optional(),
  // #668 hysteresis: firing alert resolves only once the value crosses this
  // separate restore threshold (null/omitted = same as thresholdValue).
  restoreThresholdValue: z.number().min(0).nullable().optional(),
  // #668 minimum time-in-state: breach must hold this long before firing.
  minBreachMinutes: z.number().int().min(0).max(1440).optional(),
  // #640 composite Boolean monitor: AND/OR/NOT expression tree (JSONB).
  expression: CompositeExpressionSchema.optional(),
  // #640 per-tag multi-alerts: one alert per group once thresholdValue
  // nodes in the group breach. Only valid for composite rules.
  groupBy: z.array(z.enum(COMPOSITE_GROUP_BY_KEYS)).max(3).optional(),
  // #640 breach must hold this long before firing (composite rules).
  forDurationMinutes: z.number().int().min(0).max(1440).optional(),
  // #1172 runbook link sent with every notification. Blank/null = use the
  // default for the condition type. http(s) only.
  runbookUrl: z
    .preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z
        .string()
        .max(2048)
        .refine(isHttpUrl, { message: 'runbookUrl must be an http or https URL' })
        .nullable()
    )
    .optional(),
});

// #640 cross-field checks: expressions/groups only make sense on composite
// rules. requireExpression is true on create, false on partial update (the
// expression may already be stored from the create).
function compositeRefinement(requireExpression: boolean) {
  return (
    val: { conditionType?: string; expression?: unknown; groupBy?: string[] },
    ctx: z.RefinementCtx
  ) => {
    if (val.expression !== undefined &&
        val.conditionType !== undefined &&
        val.conditionType !== 'composite') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expression'],
        message: 'expression is only valid when conditionType is composite',
      });
    }
    if (requireExpression &&
        val.conditionType === 'composite' &&
        val.expression === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expression'],
        message: 'composite rules require an expression',
      });
    }
    if (val.groupBy !== undefined &&
        val.groupBy.length > 0 &&
        val.conditionType !== undefined &&
        val.conditionType !== 'composite') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['groupBy'],
        message: 'groupBy is only valid when conditionType is composite',
      });
    }
  };
}

const AlertRuleCreateSchema = AlertRuleSchema.superRefine(compositeRefinement(true));
const AlertRuleUpdateSchema = AlertRuleSchema.partial().superRefine(compositeRefinement(false));

/**
 * GET /api/v1/alerts/rules
 * List alert rules with optional filters
 * Requires authentication (#186): rules reveal which conditions a fleet
 * operator monitors and at what thresholds — useful intelligence for an
 * attacker planning to stay below alarm thresholds. Same posture as
 * /alerts/channels (closed by #181).
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const { searchParams } = new URL(request.url);

  // #186 — coerce null → undefined; the zod schema rejects null on optional fields
  const params = AlertRulesQuerySchema.parse({
    nodeId: searchParams.get('nodeId') ?? undefined,
    isActive: searchParams.get('isActive') ? searchParams.get('isActive') === 'true' : undefined,
    severity: searchParams.get('severity') ?? undefined,
  });

  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.nodeId) {
    conditions.push(`ar.node_id = $${paramIndex++}`);
    values.push(params.nodeId);
  }

  if (params.isActive !== undefined) {
    conditions.push(`ar.is_active = $${paramIndex++}`);
    values.push(params.isActive);
  }

  if (params.severity) {
    conditions.push(`ar.severity = $${paramIndex++}`);
    values.push(params.severity);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const rules = await queryAll(`
    SELECT 
      ar.*,
      n.name as node_name,
      COALESCE(
        json_agg(
          json_build_object(
            'id', ac.id,
            'name', ac.name,
            'channelType', ac.channel_type
          )
        ) FILTER (WHERE ac.id IS NOT NULL),
        '[]'
      ) as channels
    FROM skynet.alert_rules ar
    LEFT JOIN skynet.nodes n ON ar.node_id = n.id
    LEFT JOIN skynet.alert_rule_channels arc ON ar.id = arc.rule_id
    LEFT JOIN skynet.alert_channels ac ON arc.channel_id = ac.id
    ${whereClause}
    GROUP BY ar.id, n.name
    ORDER BY ar.created_at DESC
  `, values);

  return NextResponse.json({
    success: true,
    data: rules,
  });
}

/**
 * POST /api/v1/alerts/rules
 * Create a new alert rule
 * Requires authentication (#186): rule mutation lets an attacker disable
 * alerting silently or redirect alerts via the channelIds binding.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await request.json();
  const validated = AlertRuleCreateSchema.parse(body);

  const result = await withTransaction(async (client) => {
    // Insert rule. #668 columns are included only when supplied so the
    // route keeps working if migration 149 has not been applied yet.
    const columns = [
      'name', 'description', 'node_id', 'condition_type',
      'threshold_value', 'duration_minutes', 'severity', 'is_active',
    ];
    const values: unknown[] = [
      validated.name,
      validated.description || null,
      validated.nodeId || null,
      validated.conditionType,
      validated.thresholdValue,
      validated.durationMinutes,
      validated.severity,
      validated.isActive,
    ];
    if (validated.restoreThresholdValue !== undefined) {
      columns.push('restore_threshold_value');
      values.push(validated.restoreThresholdValue);
    }
    if (validated.minBreachMinutes !== undefined) {
      columns.push('min_breach_minutes');
      values.push(validated.minBreachMinutes);
    }
    // #640 composite columns — included only when supplied so the route
    // keeps working if migration 159 has not been applied yet.
    if (validated.expression !== undefined) {
      columns.push('expression');
      values.push(JSON.stringify(validated.expression));
    }
    if (validated.groupBy !== undefined) {
      columns.push('group_by');
      values.push(validated.groupBy);
    }
    if (validated.forDurationMinutes !== undefined) {
      columns.push('for_duration_minutes');
      values.push(validated.forDurationMinutes);
    }
    // #1172 — migration 247; included only when supplied.
    if (validated.runbookUrl !== undefined) {
      columns.push('runbook_url');
      values.push(validated.runbookUrl);
    }
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
    const ruleResult = await client.query(
      `INSERT INTO skynet.alert_rules
       (${columns.join(', ')})
       VALUES (${placeholders})
       RETURNING *`,
      values
    );

    const rule = ruleResult.rows[0];

    // Link channels if provided
    if (validated.channelIds && validated.channelIds.length > 0) {
      const channelValues = validated.channelIds
        .map((_: string, i: number) => `($1, $${i + 2})`)
        .join(', ');
      await client.query(
        `INSERT INTO skynet.alert_rule_channels (rule_id, channel_id) VALUES ${channelValues}`,
        [rule.id, ...validated.channelIds]
      );
    }

    return rule;
  });

  return NextResponse.json({
    success: true,
    data: result,
  }, { status: 201 });
}

/**
 * PUT /api/v1/alerts/rules
 * Update an existing alert rule
 * Requires authentication (#186).
 */
async function putHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await request.json();
  const { id, ...updates } = body;

  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Rule ID is required' },
      { status: 400 }
    );
  }

  const validated = AlertRuleUpdateSchema.parse(updates);

  const result = await withTransaction(async (client) => {
    // Update rule
    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (validated.name !== undefined) {
      fields.push(`name = $${paramIndex++}`);
      values.push(validated.name);
    }
    if (validated.description !== undefined) {
      fields.push(`description = $${paramIndex++}`);
      values.push(validated.description);
    }
    if (validated.nodeId !== undefined) {
      fields.push(`node_id = $${paramIndex++}`);
      values.push(validated.nodeId);
    }
    if (validated.conditionType !== undefined) {
      fields.push(`condition_type = $${paramIndex++}`);
      values.push(validated.conditionType);
    }
    if (validated.thresholdValue !== undefined) {
      fields.push(`threshold_value = $${paramIndex++}`);
      values.push(validated.thresholdValue);
    }
    if (validated.durationMinutes !== undefined) {
      fields.push(`duration_minutes = $${paramIndex++}`);
      values.push(validated.durationMinutes);
    }
    if (validated.severity !== undefined) {
      fields.push(`severity = $${paramIndex++}`);
      values.push(validated.severity);
    }
    if (validated.isActive !== undefined) {
      fields.push(`is_active = $${paramIndex++}`);
      values.push(validated.isActive);
    }
    if (validated.restoreThresholdValue !== undefined) {
      fields.push(`restore_threshold_value = $${paramIndex++}`);
      values.push(validated.restoreThresholdValue);
    }
    if (validated.minBreachMinutes !== undefined) {
      fields.push(`min_breach_minutes = $${paramIndex++}`);
      values.push(validated.minBreachMinutes);
    }
    if (validated.runbookUrl !== undefined) {
      fields.push(`runbook_url = $${paramIndex++}`);
      values.push(validated.runbookUrl);
    }
    if (validated.expression !== undefined) {
      fields.push(`expression = $${paramIndex++}`);
      values.push(JSON.stringify(validated.expression));
    }
    if (validated.groupBy !== undefined) {
      fields.push(`group_by = $${paramIndex++}`);
      values.push(validated.groupBy);
    }
    if (validated.forDurationMinutes !== undefined) {
      fields.push(`for_duration_minutes = $${paramIndex++}`);
      values.push(validated.forDurationMinutes);
    }

    fields.push(`updated_at = NOW()`);

    values.push(id);

    const ruleResult = await client.query(
      `UPDATE skynet.alert_rules SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    if (ruleResult.rows.length === 0) {
      throw new Error('Rule not found');
    }

    // Update channel links if provided
    if (validated.channelIds !== undefined) {
      await client.query(
        'DELETE FROM skynet.alert_rule_channels WHERE rule_id = $1',
        [id]
      );

      if (validated.channelIds.length > 0) {
        const channelValues = validated.channelIds
          .map((_: string, i: number) => `($1, $${i + 2})`)
          .join(', ');
        await client.query(
          `INSERT INTO skynet.alert_rule_channels (rule_id, channel_id) VALUES ${channelValues}`,
          [id, ...validated.channelIds]
        );
      }
    }

    return ruleResult.rows[0];
  });

  return NextResponse.json({
    success: true,
    data: result,
  });
}

/**
 * DELETE /api/v1/alerts/rules
 * Delete an alert rule
 * Requires authentication (#186): unauth deletion is denial-of-service on
 * observability — silently removes the conditions that fire alerts.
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

  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Rule ID is required' },
      { status: 400 }
    );
  }

  await withTransaction(async (client) => {
    await client.query('DELETE FROM skynet.alert_rule_channels WHERE rule_id = $1', [id]);
    await client.query('DELETE FROM skynet.alert_rules WHERE id = $1', [id]);
  });

  return NextResponse.json({
    success: true,
    message: 'Alert rule deleted',
  });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PUT = withErrorHandling(putHandler);
export const DELETE = withErrorHandling(deleteHandler);
