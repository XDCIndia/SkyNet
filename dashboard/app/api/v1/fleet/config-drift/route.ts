import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/fleet/config-drift
 * Issue #730 — fleet-wide view of node config drift vs baseline.
 *
 * Returns every node that has reported a drift status (latest report only),
 * drifted nodes first, plus a summary count. Nodes currently diverged from
 * their declared baseline surface here with their drift items and the
 * agent-side last-checked timestamp; the per-node history lives at
 * /api/v1/nodes/[id]/config-drift.
 *
 * Query params:
 *   driftedOnly — when "true", only nodes with ok = false (default false)
 *
 * Degrades gracefully: when migration 181 has not been applied the
 * `available` flag is false and the list is empty.
 */

function isMissingTable(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

export async function GET(request: NextRequest) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const driftedOnly = searchParams.get('driftedOnly') === 'true';

    let nodes: any[] = [];
    let available = true;

    try {
      const rows = await queryAll(
        `SELECT d.node_id, n.name, d.baseline_version, d.role, d.ok, d.items,
                d.checked_at, d.updated_at
           FROM skynet.node_config_drift d
           JOIN skynet.nodes n ON n.id = d.node_id
          ${driftedOnly ? 'WHERE d.ok = false' : ''}
          ORDER BY d.ok ASC, d.updated_at DESC`
      );
      nodes = rows.map((r: any) => ({
        nodeId: r.node_id,
        nodeName: r.name,
        baselineVersion: r.baseline_version,
        role: r.role,
        ok: r.ok,
        items: r.items ?? [],
        checkedAt: r.checked_at,
        updatedAt: r.updated_at,
      }));
    } catch (err: any) {
      if (!isMissingTable(err)) throw err;
      available = false;
    }

    return NextResponse.json({
      success: true,
      data: {
        available,
        summary: {
          reporting: nodes.length,
          drifted: nodes.filter((n) => !n.ok).length,
        },
        nodes,
      },
    });
  } catch (error: any) {
    console.error('[fleet/config-drift] GET error:', error?.message);
    return NextResponse.json(
      { error: 'Failed to load fleet config drift', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
