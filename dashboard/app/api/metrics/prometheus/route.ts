/**
 * GET /api/metrics/prometheus — deprecated (ADR-012, #1099).
 * Was an alias of /api/v1/metrics (identical response), so it is now a 308 to
 * it, query string preserved. Delete one release after this lands.
 */

import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return NextResponse.redirect(new URL(`/api/v1/metrics${request.nextUrl.search}`, request.url), 308);
}
