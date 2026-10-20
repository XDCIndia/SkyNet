/**
 * GET /api/v1/widget/status — #1167
 *
 * Tiny public status widget. No auth (same precedent as /api/v1/status, whose
 * 30 s cached payload it projects). Fixed keys only:
 *   { status, networks: [{ network, status }], updated_at }
 *
 * ?format=json (default) | svg (embeddable badge image) | html (iframe badge)
 *
 * CORS: read-only GET/OPTIONS, any origin, no credentials, no custom headers.
 * The payload carries no sensitive data, so a wildcard origin is safe here.
 */
import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { buildStatusPagePayload, STATUS_PAGE_CACHE_TTL_SECONDS } from '@/lib/status-page';
import { toWidgetStatus, renderBadgeSvg, renderBadgeHtml } from '@/lib/widget-status';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const BASE_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': `public, max-age=${STATUS_PAGE_CACHE_TTL_SECONDS}, stale-while-revalidate=${STATUS_PAGE_CACHE_TTL_SECONDS}`,
};

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...BASE_HEADERS, 'Access-Control-Max-Age': '86400' },
  });
}

export async function GET(request: NextRequest) {
  const format = request.nextUrl.searchParams.get('format') ?? 'json';
  if (!['json', 'svg', 'html'].includes(format)) {
    return NextResponse.json(
      { error: 'format must be json, svg or html', code: 'BAD_REQUEST' },
      { status: 400, headers: { 'Access-Control-Allow-Origin': '*' } },
    );
  }

  try {
    const widget = toWidgetStatus(await buildStatusPagePayload());

    if (format === 'svg') {
      return new NextResponse(renderBadgeSvg(widget.status), {
        headers: { ...BASE_HEADERS, 'Content-Type': 'image/svg+xml; charset=utf-8' },
      });
    }
    if (format === 'html') {
      return new NextResponse(renderBadgeHtml(widget.status), {
        headers: {
          ...BASE_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *",
        },
      });
    }
    return NextResponse.json(widget, { headers: BASE_HEADERS });
  } catch (err) {
    logger.error('Widget status failed', err as Error);
    return NextResponse.json(
      { error: 'Status unavailable', code: 'INTERNAL_ERROR' },
      { status: 503, headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } },
    );
  }
}
