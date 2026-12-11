/**
 * Client-Version CVE Flags — Issue #705
 *
 * GET /api/v1/clients/cves → per-node flags for client builds matching the
 * curated CVE registry, plus the fleet-wide summary behind the dashboard
 * banner. Flags are maintained in skynet.node_cve_status (migration 147) by
 * the ClientCveMonitor background job (lib/client-cve-monitor.ts).
 * Dashboard read requests are served without an API key, like
 * /api/v1/explorers.
 *
 * Query params:
 *   ?nodeId=<uuid> — restrict flags to one node (per-node flag on the
 *                    node detail page).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  CLIENT_CVE_REGISTRY,
  getClientCveFlags,
  summarizeFleetCves,
  type CveMatch,
} from '@/lib/client-cve-monitor';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const nodeId = request.nextUrl.searchParams.get('nodeId') || undefined;
    const { rows, storageReady } = await getClientCveFlags(nodeId);

    // Group stored flags per node for the per-node flag rendering.
    const byNode = new Map<string, { nodeId: string; nodeName: string; clientVersion: string | null; flags: unknown[] }>();
    for (const row of rows) {
      let node = byNode.get(row.node_id);
      if (!node) {
        node = { nodeId: row.node_id, nodeName: row.node_name, clientVersion: row.client_version, flags: [] };
        byNode.set(row.node_id, node);
      }
      (node.flags as unknown[]).push({
        id: row.cve_id,
        severity: row.severity,
        exploitable: row.exploitable,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
      });
    }

    // Fleet-wide banner summary, computed from the stored flags through the
    // same aggregation the scanner uses (severity/exploitable rehydrated
    // from the registry so the summary stays consistent with the data).
    const registry = new Map(CLIENT_CVE_REGISTRY.map((e) => [e.id, e]));
    const perNode = new Map<string, CveMatch[]>();
    for (const row of rows) {
      const cve = registry.get(row.cve_id);
      if (!cve) continue; // flag for a CVE removed from the registry — ignore
      const list = perNode.get(row.node_id) ?? [];
      list.push({ cve, clientKey: '', reportedVersion: null });
      perNode.set(row.node_id, list);
    }
    const summary = summarizeFleetCves(
      [...perNode.entries()].map(([nodeId, matches]) => ({ nodeId, matches }))
    );

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        registry: CLIENT_CVE_REGISTRY.map((e) => ({
          id: e.id,
          title: e.title,
          severity: e.severity,
          exploitable: e.exploitable,
          clientKeys: e.clientKeys,
          fixedIn: e.fixedIn,
          affectedSince: e.affectedSince ?? null,
          advisoryUrl: e.advisoryUrl,
          notes: e.notes ?? null,
        })),
        summary,
        nodes: [...byNode.values()],
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching client CVE flags:', error);
    return NextResponse.json(
      { error: 'Failed to fetch client CVE flags', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
