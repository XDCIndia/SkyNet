import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { getRegistryMeta, listEntityLabels } from '@/lib/entity-labels';

const MAX_LIMIT = 500;

/**
 * GET /api/v1/labels
 *
 * Entity label registry for XDC addresses (issue #726). Lists curated,
 * versioned labels for known addresses (masternode operators, foundation,
 * exchanges, bridges, system addresses, contracts).
 *
 * Query params:
 *   category — filter by category (e.g. masternode-operator, foundation,
 *              exchange, bridge, system, contract)
 *   q        — substring search across label, address, and entity
 *   limit    — page size (default 100, max 500)
 *   offset   — pagination offset (default 0)
 */
export async function GET(request: NextRequest) {
  try {
    const params = new URL(request.url).searchParams;
    const category = params.get('category');
    const q = params.get('q');

    const rawLimit = Number.parseInt(params.get('limit') ?? '100', 10);
    const rawOffset = Number.parseInt(params.get('offset') ?? '0', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : 100;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    const meta = getRegistryMeta();
    const { labels, total } = listEntityLabels({ category, q, limit, offset });

    return NextResponse.json(
      {
        success: true,
        version: meta.version,
        updatedAt: meta.updatedAt,
        categories: meta.categories,
        total,
        count: labels.length,
        limit,
        offset,
        labels,
        timestamp: new Date().toISOString(),
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'public, s-maxage=60' },
      },
    );
  } catch (error: any) {
    console.error('Error listing entity labels:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to list entity labels',
        message: error.message,
      },
      { status: 500 },
    );
  }
}
