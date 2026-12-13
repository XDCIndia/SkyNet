/**
 * SkyNet Marketplace — Issue #436
 *
 * GET  /api/v1/marketplace?category=plugin&q=grafana&official=true
 *   Browse marketplace listings (plugins, integrations, services). Public
 *   dashboard read, like /api/v1/snapshots. Only 'published' listings are
 *   returned; when migration 211 has not been applied the curated catalog
 *   is served with storageReady=false.
 *
 * POST /api/v1/marketplace
 *   Submit a community listing. Requires an operator API key; the listing
 *   lands as status 'pending' and is not publicly listed until published.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  isDashboardReadRequest,
  badRequestResponse, requirePermission } from '@/lib/auth';
import {
  listMarketplaceListings,
  submitMarketplaceListing,
  validateListingInput,
  MARKETPLACE_CATEGORIES,
  MARKETPLACE_STORAGE_NOT_READY,
  type MarketplaceCategory,
} from '@/lib/marketplace';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const params = request.nextUrl.searchParams;
    const categoryParam = params.get('category');
    if (categoryParam && !MARKETPLACE_CATEGORIES.includes(categoryParam as MarketplaceCategory)) {
      return badRequestResponse(`category must be one of: ${MARKETPLACE_CATEGORIES.join(', ')}`);
    }

    const { listings, storageReady } = await listMarketplaceListings({
      category: (categoryParam as MarketplaceCategory) ?? undefined,
      q: params.get('q') ?? undefined,
      officialOnly: params.get('official') === 'true',
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        categories: MARKETPLACE_CATEGORIES,
        count: listings.length,
        listings,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching marketplace listings:', error);
    return NextResponse.json(
      { error: 'Failed to fetch marketplace listings', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return badRequestResponse('Body must be valid JSON.');
    }

    const validation = validateListingInput(body);
    if (!validation.ok) {
      return badRequestResponse(validation.errors.join(' '));
    }

    const listing = await submitMarketplaceListing(validation.value);
    return NextResponse.json({ success: true, data: { listing } }, { status: 201 });
  } catch (error: any) {
    if (error?.message === MARKETPLACE_STORAGE_NOT_READY) {
      return NextResponse.json(
        { error: 'Marketplace storage is not ready — apply migration 211.', code: 'STORAGE_NOT_READY' },
        { status: 503 }
      );
    }
    // Unique violation on the slug → already submitted.
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: 'A listing with this name already exists.', code: 'DUPLICATE_LISTING' },
        { status: 409 }
      );
    }
    console.error('Error submitting marketplace listing:', error);
    return NextResponse.json(
      { error: 'Failed to submit marketplace listing', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
