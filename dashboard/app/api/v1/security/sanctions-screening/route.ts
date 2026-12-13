/**
 * Sanctions Screening — Issue #669
 *
 * GET /api/v1/security/sanctions-screening → active sanctions-screening
 * matches: masternode coinbase/owner addresses and fleet peer coinbases
 * listed by the curated address set or an enabled external list
 * (lib/sanctions-screening.ts). Matches are maintained in
 * skynet.sanctions_screening_matches (migration 203) by the
 * SanctionsScreeningMonitor background job (or POST /api/cron/sanctions-screening).
 * Dashboard read requests are served without an API key, like
 * /api/v1/security/threat-intel.
 *
 * POST /api/v1/security/sanctions-screening → trigger an out-of-band scan
 * (authenticated; mirrors the manual scan triggers on other monitors).
 *
 * Query params:
 *   ?all=1     — include resolved matches (default: active only).
 *   ?limit=N   — max matches returned (1-1000, default 200).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  CURATED_SANCTIONED_ADDRESSES,
  CURATED_SANCTIONS_FEEDS,
  getSanctionsScreeningMatches,
  getSanctionsScreeningStat,
  resolveListSources,
  runSanctionsScreeningScan,
} from '@/lib/sanctions-screening';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = request.nextUrl;
    const activeOnly = searchParams.get('all') !== '1';
    const limitParam = searchParams.get('limit');
    const limit = limitParam === null ? undefined : parseInt(limitParam, 10);
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 1000)) {
      return NextResponse.json(
        { success: false, error: 'Invalid limit filter (expected 1-1000)' },
        { status: 400 },
      );
    }

    const { rows, storageReady } = await getSanctionsScreeningMatches({ activeOnly, limit });
    const enabledLists = resolveListSources();
    const stat = await getSanctionsScreeningStat();

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        lists: {
          enabled: enabledLists.map((l) => ({ id: l.id, name: l.name, url: l.url, format: l.format })),
          available: CURATED_SANCTIONS_FEEDS.map((l) => ({
            id: l.id,
            name: l.name,
            format: l.format,
            enabledByDefault: l.enabledByDefault,
          })),
          curatedAddresses: CURATED_SANCTIONED_ADDRESSES.length,
        },
        stat,
        matches: rows,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    // Scan trigger mutates state (match rows, alerts, banners) — always authenticated.
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const summary = await runSanctionsScreeningScan();
    return NextResponse.json({ success: true, data: summary });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
