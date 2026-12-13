import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  computeOperatorDiversity,
  operatorRegistryAvailable,
} from '@/lib/operator-attribution';
import {
  buildNodeAttributions,
  collectOperatorAttributionInputs,
} from '@/lib/operator-attribution-db';

/**
 * GET /api/v1/network/operator-diversity
 *
 * Operator attribution and operator-weighted diversity (issue #646): every
 * live fleet node is attributed to an operator — stored manual attributions
 * first, then clustering heuristics (shared masternode registration
 * address, shared coinbase, IPv4 /24 + client + node-name base) — and
 * concentration metrics (HHI, Nakamoto coefficient, top-operator share) are
 * computed over operator node counts rather than raw nodes, so five nodes
 * run by one operator count once. Unregistered heuristic clusters surface
 * as pseudo-operators so concentration is visible before curation;
 * unattributed nodes are reported separately (unknown ownership is not
 * independence).
 *
 * Aggregated network data, so dashboard read requests are allowed like
 * /api/v1/network/decentralization. Degrades gracefully: when migration
 * 160 has not been applied the report still computes heuristic
 * attributions with `persisted: false`.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const persisted = await operatorRegistryAvailable();
    const inputs = await collectOperatorAttributionInputs();
    const attributions = buildNodeAttributions(inputs);
    const diversity = computeOperatorDiversity(attributions);

    return NextResponse.json(
      {
        success: true,
        data: {
          generatedAt: new Date().toISOString(),
          persisted,
          diversity,
          attributions,
        },
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60' } },
    );
  } catch (error: any) {
    console.error('Error building operator diversity report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build operator diversity report' },
      { status: 500 },
    );
  }
}
