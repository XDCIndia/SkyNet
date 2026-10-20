/**
 * Masternode / fleet widget plumbing (#1167): auth, rate limit, 30 s cache,
 * json/svg/html output. Auth is an API key with read/admin permission, or an
 * active share link token (?token=, lib/share-links.ts). 401/404 carry no detail.
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { checkRateLimit, getClientIP } from '@/lib/rate-limiter';
import { fetchShareLinkByToken, evaluateShareLink, isValidShareTokenFormat } from '@/lib/share-links';
import { query } from '@/lib/db';
import type { MasternodeWidgetRow } from '@/lib/db/queries/widget';
import { memGet, memSet } from '@/lib/cache';
import { weiToXdcString } from '@/lib/reward-ledger';
import { renderBadgeSvg, renderBadgeHtml } from '@/lib/widget-status';
import type { PublicStatus } from '@/lib/status-page';

export const WIDGET_CACHE_TTL_SECONDS = 30;

/** Fixed payload — these keys and no others. */
export interface WidgetPayload {
  status: PublicStatus;
  /** Percent 0-100 from sealing_stats (latest epoch); null when unmeasured (never fabricated). */
  signing_rate: number | null;
  last_reward: { epoch: number; xdc: string } | null;
  unresolved_alerts: number;
  updated_at: string;
}

export const WIDGET_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
  // Authenticated responses must not be shared-cached.
  'Cache-Control': `private, max-age=${WIDGET_CACHE_TTL_SECONDS}`,
  Vary: 'Authorization',
};

export function widgetOptions(): NextResponse {
  return new NextResponse(null, { status: 204, headers: { ...WIDGET_HEADERS, 'Access-Control-Max-Age': '86400' } });
}

function deny(status: 400 | 401 | 404 | 429, code: string, extra: Record<string, string> = {}) {
  return NextResponse.json({ error: code }, { status, headers: { ...WIDGET_HEADERS, 'Cache-Control': 'no-store', ...extra } });
}

async function widgetAuthorized(request: NextRequest): Promise<boolean> {
  const auth = await authenticateRequest(request);
  if (auth.valid) return hasPermission(auth, 'read') || hasPermission(auth, 'admin');
  const token = request.nextUrl.searchParams.get('token');
  if (!token || !isValidShareTokenFormat(token)) return false;
  const row = await fetchShareLinkByToken((t, p) => query(t, p), token);
  return evaluateShareLink(row) === 'active';
}

export function fleetStatusFromCounts(total: number, online: number): PublicStatus {
  if (total === 0) return 'unknown';
  const r = online / total;
  return r >= 1 ? 'operational' : r >= 0.8 ? 'degraded_performance' : r >= 0.5 ? 'partial_outage' : 'major_outage';
}

export function masternodeStatusToPublic(s: string | null): PublicStatus {
  if (s === 'MASTERNODE') return 'operational';
  if (s === 'PROPOSED') return 'degraded_performance';
  if (s === 'SLASHED' || s === 'RESIGNED') return 'major_outage';
  return 'unknown';
}

export function signingRate(assigned: number | string | null | undefined, missed: number | string | null | undefined): number | null {
  const a = Number(assigned);
  const m = Number(missed ?? 0);
  if (assigned == null || !Number.isFinite(a) || a <= 0 || !Number.isFinite(m)) return null;
  return Math.round(((a - m) / a) * 10000) / 100;
}

export function buildMasternodePayload(
  row: Pick<MasternodeWidgetRow, 'status' | 'last_reward_wei' | 'last_reward_epoch' | 'unresolved_alerts'> &
    Partial<Pick<MasternodeWidgetRow, 'assigned_slots' | 'missed_slots'>>,
  now = new Date(),
): WidgetPayload {
  return {
    status: masternodeStatusToPublic(row.status),
    // Same formula as xdc_masternode_signing_rate (#1196); null when no slots were assigned.
    signing_rate: signingRate(row.assigned_slots, row.missed_slots),
    last_reward:
      row.last_reward_wei !== null && row.last_reward_epoch !== null
        ? { epoch: row.last_reward_epoch, xdc: weiToXdcString(row.last_reward_wei) }
        : null,
    unresolved_alerts: parseInt(row.unresolved_alerts, 10) || 0,
    updated_at: now.toISOString(),
  };
}

/** auth -> rate limit -> 30 s cache -> format. `build` returns null for an unknown subject (404). */
export async function serveWidget(
  request: NextRequest,
  cacheKey: string,
  build: () => Promise<WidgetPayload | null>,
): Promise<NextResponse> {
  const format = request.nextUrl.searchParams.get('format') ?? 'json';
  if (!['json', 'svg', 'html'].includes(format)) return deny(400, 'BAD_REQUEST');

  const rate = checkRateLimit(getClientIP(request), 'public');
  if (rate.limited) return deny(429, 'RATE_LIMITED', rate.retryAfter ? { 'Retry-After': String(rate.retryAfter) } : {});

  if (!(await widgetAuthorized(request))) return deny(401, 'UNAUTHORIZED');

  let payload = memGet<WidgetPayload>(cacheKey);
  if (!payload) {
    const built = await build();
    if (!built) return deny(404, 'NOT_FOUND');
    payload = built;
    memSet(cacheKey, payload, WIDGET_CACHE_TTL_SECONDS);
  }

  if (format === 'svg') {
    return new NextResponse(renderBadgeSvg(payload.status), { headers: { ...WIDGET_HEADERS, 'Content-Type': 'image/svg+xml; charset=utf-8' } });
  }
  if (format === 'html') {
    return new NextResponse(renderBadgeHtml(payload.status), {
      headers: {
        ...WIDGET_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *",
      },
    });
  }
  return NextResponse.json(payload, { headers: WIDGET_HEADERS });
}
