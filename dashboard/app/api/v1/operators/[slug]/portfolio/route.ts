import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { operatorRegistryAvailable } from '@/lib/operator-attribution';
import {
  buildNodeAttributions,
  collectOperatorAttributionInputs,
} from '@/lib/operator-attribution-db';
import {
  buildOperatorPortfolio,
  completeDueUnbonding,
  lifecycleTableAvailable,
} from '@/lib/masternode-lifecycle';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/operators/:slug/portfolio
 *
 * Operator portfolio rollup (Issue #743): a single ops view aggregating
 * uptime, all-time rewards, and active alerts across every node attributed
 * to one operator (attribution reuses the #646 registry + clustering), plus
 * the operator's unbonding entries with their countdowns. Distinct from
 * /api/v1/network/operator-diversity — that endpoint is the network's
 * concentration view; this one is the operator's own fleet view.
 *
 * Dashboard read requests are allowed like other v1 GETs. Degrades
 * gracefully: `persisted` reflects the operator registry (migration 160)
 * and `lifecyclePersisted` the lifecycle table (migration 171); an
 * unattributed slug simply yields an empty portfolio.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { slug: rawSlug } = await params;
    const slug = (rawSlug ?? '').trim().toLowerCase();
    if (slug === '') {
      return NextResponse.json(
        { success: false, error: 'operator slug is required' },
        { status: 400 },
      );
    }

    const [persisted, lifecyclePersisted, inputs] = await Promise.all([
      operatorRegistryAvailable(),
      lifecycleTableAvailable(),
      collectOperatorAttributionInputs(),
    ]);

    if (lifecyclePersisted) {
      // Flip completed unbonding windows before the rollup reads them.
      await completeDueUnbonding();
    }

    const attributions = buildNodeAttributions(inputs);
    const attributedNodes = attributions
      .filter(a => a.operator === slug)
      .map(a => ({ nodeKey: a.nodeKey }));

    const portfolio = await buildOperatorPortfolio(slug, attributedNodes);

    return NextResponse.json(
      {
        success: true,
        data: { portfolio, persisted, lifecyclePersisted },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  } catch (error: any) {
    console.error('Error building operator portfolio:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build operator portfolio' },
      { status: 500 },
    );
  }
}
