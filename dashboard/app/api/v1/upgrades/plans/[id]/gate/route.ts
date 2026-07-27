import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import {
  authenticateRequest,
  unauthorizedResponse,
  forbiddenResponse,
  badRequestResponse,
  serverErrorResponse,
  hasPermission,
  isDashboardReadRequest,
} from '@/lib/auth';
import {
  evaluateGate,
  mergeThresholds,
  selectCanaryCohort,
  type GateThresholds,
  type NodeHealthSample,
} from '@/lib/rollout-gate';

export const dynamic = 'force-dynamic';

/**
 * Issue #731 — Post-upgrade rollout health gate (canary cohort verification).
 *
 * GET  /api/v1/upgrades/plans/[id]/gate  — gate evaluation history for a plan.
 * POST /api/v1/upgrades/plans/[id]/gate  — evaluate the gate now and record
 *       the verdict in skynet.rollout_health_gates (migration 180). Admin-only.
 */

interface RouteContext {
  params: Promise<{ id: string }>;
}

function tableMissing(error: any): boolean {
  return error?.code === '42P01';
}

function parsePlanId(raw: string): number | null {
  const id = Number.parseInt(raw, 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * GET /api/v1/upgrades/plans/[id]/gate
 * List gate evaluations for an upgrade plan, newest first. Read-only for the
 * dashboard and any valid API key.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id } = await context.params;
    const planId = parsePlanId(id);
    if (planId === null) {
      return badRequestResponse('Invalid plan id');
    }

    const result = await query(
      `SELECT id, plan_id, cohort, status, node_ids, thresholds, results,
              healthy_percent, evaluated_at, evaluated_by, notes,
              created_at, updated_at
       FROM skynet.rollout_health_gates
       WHERE plan_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [planId]
    );

    return NextResponse.json({ success: true, data: result.rows });
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'rollout_health_gates table missing — run migration 180' },
        { status: 503 }
      );
    }
    console.error('List rollout gates error:', error?.message);
    return serverErrorResponse();
  }
}

/**
 * POST /api/v1/upgrades/plans/[id]/gate
 * Evaluate the rollout health gate for a plan and persist the verdict.
 *
 * Body (all optional):
 *   cohort          — 'canary' (default) | 'fleet'
 *   canaryPercent   — cohort size as % of the plan's nodes (default 10)
 *   canarySize      — exact cohort size (wins over canaryPercent)
 *   thresholds      — partial GateThresholds overrides
 *   evaluatedBy     — audit label (defaults to 'api')
 *   notes           — free-text stored on the gate row
 *
 * The gate fails closed: a cohort with no recent metrics yields 'halted',
 * which must block the fleet rollout just like 'failed'.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const { id } = await context.params;
    const planId = parsePlanId(id);
    if (planId === null) {
      return badRequestResponse('Invalid plan id');
    }

    let body: any = {};
    try {
      body = await request.json();
    } catch {
      body = {}; // empty body is fine — everything has defaults
    }

    const cohort = body?.cohort ?? 'canary';
    if (cohort !== 'canary' && cohort !== 'fleet') {
      return badRequestResponse("Invalid cohort. Must be 'canary' or 'fleet'");
    }

    const planResult = await query(
      `SELECT id, name, target_version, strategy, node_ids, status
       FROM skynet.upgrade_plans
       WHERE id = $1`,
      [planId]
    );
    if (planResult.rowCount === 0) {
      return NextResponse.json(
        { success: false, error: 'Upgrade plan not found' },
        { status: 404 }
      );
    }
    const plan = planResult.rows[0];
    const planNodeIds: string[] = Array.isArray(plan.node_ids) ? plan.node_ids : [];

    const cohortNodeIds =
      cohort === 'fleet'
        ? planNodeIds
        : selectCanaryCohort(planNodeIds, {
            size: typeof body?.canarySize === 'number' ? body.canarySize : undefined,
            percent: typeof body?.canaryPercent === 'number' ? body.canaryPercent : undefined,
          });

    if (cohortNodeIds.length === 0) {
      return badRequestResponse('Upgrade plan has no nodes to evaluate');
    }

    const thresholds: GateThresholds = mergeThresholds(body?.thresholds);

    // Latest metric sample per cohort node. Staleness is judged by
    // evaluateGate() against thresholds.windowMinutes, so no SQL time filter.
    const metricsResult = await query(
      `SELECT DISTINCT ON (m.node_id)
              m.node_id, m.block_height, m.peer_count, m.rpc_latency_ms,
              m.is_syncing, m.client_version, m.collected_at
       FROM skynet.node_metrics m
       WHERE m.node_id = ANY($1)
       ORDER BY m.node_id, m.collected_at DESC`,
      [cohortNodeIds]
    );

    const sampleByNode = new Map<string, NodeHealthSample>();
    for (const row of metricsResult.rows) {
      sampleByNode.set(String(row.node_id), {
        nodeId: String(row.node_id),
        blockHeight: row.block_height !== null ? Number(row.block_height) : null,
        peerCount: row.peer_count !== null ? Number(row.peer_count) : null,
        rpcLatencyMs: row.rpc_latency_ms !== null ? Number(row.rpc_latency_ms) : null,
        isSyncing: row.is_syncing ?? null,
        clientVersion: row.client_version ?? null,
        collectedAtMs: row.collected_at ? new Date(row.collected_at).getTime() : null,
      });
    }

    // Nodes without any metric row still get a sample — evaluateNodeHealth
    // fails them closed with 'no metrics reported'.
    const samples: NodeHealthSample[] = cohortNodeIds.map(
      (nodeId) =>
        sampleByNode.get(nodeId) ?? {
          nodeId,
          blockHeight: null,
          peerCount: null,
          rpcLatencyMs: null,
          isSyncing: null,
          clientVersion: null,
          collectedAtMs: null,
        }
    );

    const verdict = evaluateGate(samples, thresholds, plan.target_version ?? null);

    const insert = await query(
      `INSERT INTO skynet.rollout_health_gates
         (plan_id, cohort, status, node_ids, thresholds, results,
          healthy_percent, evaluated_at, evaluated_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9)
       RETURNING id, plan_id, cohort, status, node_ids, thresholds, results,
                 healthy_percent, evaluated_at, evaluated_by, notes,
                 created_at, updated_at`,
      [
        planId,
        cohort,
        verdict.status,
        cohortNodeIds,
        JSON.stringify(thresholds),
        JSON.stringify(verdict),
        verdict.healthyPercent,
        typeof body?.evaluatedBy === 'string' ? body.evaluatedBy.slice(0, 120) : 'api',
        typeof body?.notes === 'string' ? body.notes : null,
      ]
    );

    return NextResponse.json(
      { success: true, data: insert.rows[0] },
      { status: 201 }
    );
  } catch (error: any) {
    if (tableMissing(error)) {
      return NextResponse.json(
        { success: false, error: 'rollout_health_gates table missing — run migration 180' },
        { status: 503 }
      );
    }
    console.error('Evaluate rollout gate error:', error?.message);
    return serverErrorResponse();
  }
}
