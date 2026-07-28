import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import { computeDivergenceState } from '@/lib/client-divergence';

/**
 * GET /api/v1/fleet/client-divergence
 * Issue #474 — fleet consensus view: per-client-type divergence counters
 * and the list of currently diverged/lagging multi-client nodes.
 */
export async function GET(request: NextRequest) {
  try {
    let auth: { valid: boolean; nodeId?: string; permissions?: string[]; error?: string } = { valid: true };
    if (!isDashboardReadRequest(request)) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    // Latest heads for all multi-client nodes
    const headsResult = await query(
      `SELECT h.node_id, n.name AS node_name, h.client_type, h.client_version,
              h.block_height, h.head_hash
       FROM skynet.node_client_heads h
       JOIN skynet.nodes n ON n.id = h.node_id AND n.is_active = true
       WHERE h.updated_at > NOW() - INTERVAL '15 minutes'
       ORDER BY h.node_id, h.client_type`
    );

    // Group by node and evaluate state
    const byNode = new Map<string, { nodeName: string; heads: any[] }>();
    for (const row of headsResult.rows) {
      if (!byNode.has(row.node_id)) {
        byNode.set(row.node_id, { nodeName: row.node_name, heads: [] });
      }
      byNode.get(row.node_id)!.heads.push(row);
    }

    const nodes: {
      nodeId: string; nodeName: string; state: string; heightSpread: number; clientCount: number;
    }[] = [];
    const perClientType: Record<string, { total: number; diverged: number; lagging: number }> = {};

    for (const [nodeId, { nodeName, heads }] of byNode) {
      if (heads.length < 2) continue; // single-client node — nothing to compare

      const { state, heightSpread } = computeDivergenceState(heads);
      nodes.push({ nodeId, nodeName, state, heightSpread, clientCount: heads.length });

      for (const h of heads) {
        const ct = h.client_type || 'unknown';
        if (!perClientType[ct]) perClientType[ct] = { total: 0, diverged: 0, lagging: 0 };
        perClientType[ct]!.total++;
        if (state === 'diverged') perClientType[ct]!.diverged++;
        if (state === 'lagging') perClientType[ct]!.lagging++;
      }
    }

    // Diverged first, then lagging, then agree
    const order: Record<string, number> = { diverged: 0, lagging: 1, agree: 2 };
    nodes.sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3));

    return NextResponse.json({
      nodes,
      perClientType,
      summary: {
        multiClientNodes: nodes.length,
        diverged: nodes.filter((n) => n.state === 'diverged').length,
        lagging: nodes.filter((n) => n.state === 'lagging').length,
        agree: nodes.filter((n) => n.state === 'agree').length,
      },
    });
  } catch (error: any) {
    console.error('Error fetching fleet client divergence:', error);
    return NextResponse.json(
      { error: 'Failed to fetch fleet client divergence', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
