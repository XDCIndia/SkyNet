import { NextRequest, NextResponse } from 'next/server';
import { queryAll, queryOne } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/nodes/[id]/config-drift
 * Issue #730 — per-node config drift status and history.
 *
 * Returns:
 *   - status: latest effective-vs-baseline drift report from
 *     skynet.node_config_drift (migration 181), including the agent-side
 *     last-checked timestamp (checkedAt) and the drift items.
 *   - history: drift status changes from skynet.node_config_drift_history,
 *     newest first (one row per drift-signature change).
 *
 * Query params:
 *   limit — max history rows to return (default 50, max 200)
 *
 * Both tables degrade gracefully: when migration 181 has not been applied
 * the `available` flag is false and status/history are empty.
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function isMissingTable(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const nodeId = (await params).id;

    const { searchParams } = new URL(request.url);
    const parsedLimit = parseInt(searchParams.get('limit') || String(DEFAULT_LIMIT), 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, MAX_LIMIT)
      : DEFAULT_LIMIT;

    const node = await queryOne(
      'SELECT id, name FROM skynet.nodes WHERE id = $1',
      [nodeId]
    );
    if (!node) {
      return NextResponse.json(
        { error: 'Node not found', code: 'NODE_NOT_FOUND' },
        { status: 404 }
      );
    }

    let status: any = null;
    let history: any[] = [];
    let available = true;

    try {
      const row = await queryOne(
        `SELECT baseline_version, role, ok, items, checked_at, updated_at
           FROM skynet.node_config_drift
          WHERE node_id = $1`,
        [nodeId]
      );
      if (row) {
        status = {
          baselineVersion: row.baseline_version,
          role: row.role,
          ok: row.ok,
          items: row.items ?? [],
          checkedAt: row.checked_at,
          updatedAt: row.updated_at,
        };
      }

      const rows = await queryAll(
        `SELECT id, baseline_version, ok, items, checked_at, recorded_at
           FROM skynet.node_config_drift_history
          WHERE node_id = $1
          ORDER BY recorded_at DESC
          LIMIT $2`,
        [nodeId, limit]
      );
      history = rows.map((r: any) => ({
        id: r.id,
        baselineVersion: r.baseline_version,
        ok: r.ok,
        items: r.items ?? [],
        checkedAt: r.checked_at,
        recordedAt: r.recorded_at,
      }));
    } catch (err: any) {
      if (!isMissingTable(err)) throw err;
      available = false;
    }

    return NextResponse.json({
      success: true,
      data: {
        nodeId,
        nodeName: node.name,
        available,
        status,
        history,
      },
    });
  } catch (error: any) {
    console.error('[config-drift] GET error:', error?.message);
    return NextResponse.json(
      { error: 'Failed to load config drift status', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
