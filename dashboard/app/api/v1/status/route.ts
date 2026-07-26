/**
 * GET /api/v1/status
 *
 * Public network status page payload — Issue #641. No auth required (same
 * precedent as /api/v1/health): this feeds the unauthenticated /status page
 * and any external status consumers.
 *
 * Auto-generated from consensus telemetry (XDPoS RPC probes per network) and
 * SkyNet pipeline telemetry (self_metrics / node_metrics / rpc_probe_results).
 *
 * Query params:
 *   ?network=mainnet|apothem|<chain-id> — restrict the response to one
 *     network (platform components are always included). Unknown names get
 *     a 400; the chain registry (#495) defines valid names.
 *
 * Response shape:
 *   { "generatedAt": "<iso>",
 *     "overall": "operational"|"degraded_performance"|"partial_outage"|"major_outage",
 *     "networks": [ { "network": "mainnet", "chainId": 50, "name": "XDC Mainnet",
 *                     "status": "operational"|...|"unknown",
 *                     "components": [ { "id": "consensus", "name": ..., "status": ...,
 *                                       "detail": ... } ] } ],
 *     "platform": { "status": ..., "components": [ ... ] } }
 *
 * The payload is cached in-process for 30 s (lib/status-page.ts) and the
 * response carries a matching Cache-Control — always HTTP 200 unless the
 * build itself throws.
 */
import { NextRequest, NextResponse } from 'next/server';
import { chainIdForNetworkName } from '@/lib/chains';
import { logger } from '@/lib/logger';
import {
  buildStatusPagePayload,
  computeOverallStatus,
  STATUS_PAGE_CACHE_TTL_SECONDS,
} from '@/lib/status-page';

export const dynamic = 'force-dynamic'; // payload is TTL-cached in-process
export const runtime = 'nodejs'; // DB + net access for telemetry probes

export async function GET(request: NextRequest) {
  const networkParam = request.nextUrl.searchParams.get('network');

  if (networkParam && chainIdForNetworkName(networkParam) === undefined) {
    return NextResponse.json(
      { error: `Unknown network "${networkParam}"`, code: 'UNKNOWN_NETWORK' },
      { status: 400 },
    );
  }

  try {
    const payload = await buildStatusPagePayload();

    if (networkParam) {
      const chainId = chainIdForNetworkName(networkParam);
      payload.networks = payload.networks.filter((n) => n.chainId === chainId);
      payload.overall = computeOverallStatus([
        ...payload.networks.map((n) => n.status),
        payload.platform.status,
      ]);
    }

    return NextResponse.json(payload, {
      headers: {
        'Cache-Control': `public, max-age=${STATUS_PAGE_CACHE_TTL_SECONDS}, stale-while-revalidate=${STATUS_PAGE_CACHE_TTL_SECONDS}`,
      },
    });
  } catch (err) {
    logger.error('Status page payload failed', err as Error);
    return NextResponse.json(
      { error: 'Failed to build status payload', code: 'INTERNAL_ERROR' },
      { status: 500 },
    );
  }
}
