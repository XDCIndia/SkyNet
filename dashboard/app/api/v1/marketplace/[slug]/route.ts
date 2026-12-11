/**
 * SkyNet Marketplace — Issue #436
 *
 * GET /api/v1/marketplace/<slug>
 *   Fetch a single published listing by slug. Public dashboard read.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import { getMarketplaceListing } from '@/lib/marketplace';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { slug } = await params;
    const { listing, storageReady } = await getMarketplaceListing(slug);
    if (!listing) {
      return notFoundResponse(`Marketplace listing '${slug}'`);
    }

    return NextResponse.json({ success: true, data: { storageReady, listing } });
  } catch (error: any) {
    console.error('Error fetching marketplace listing:', error);
    return NextResponse.json(
      { error: 'Failed to fetch marketplace listing', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
