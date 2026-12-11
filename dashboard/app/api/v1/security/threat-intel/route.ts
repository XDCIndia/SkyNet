/**
 * Threat-Intel Matches — Issue #687
 *
 * GET /api/v1/security/threat-intel → active threat-intel matches: observed
 * peer IPs / watched contract addresses listed by the curated indicator set
 * or an enabled external feed (lib/threat-intel.ts). Matches are maintained
 * in skynet.threat_intel_matches (migration 192) by the ThreatIntelMonitor
 * background job. Dashboard read requests are served without an API key,
 * like /api/v1/clients/cves.
 *
 * POST /api/v1/security/threat-intel → trigger an out-of-band scan
 * (authenticated; mirrors the manual scan triggers on other monitors).
 *
 * Query params:
 *   ?all=1     — include resolved matches (default: active only).
 *   ?limit=N   — max matches returned (1-1000, default 200).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  CURATED_THREAT_FEEDS,
  CURATED_THREAT_IOCS,
  getThreatIntelMatches,
  resolveFeedSources,
  runThreatIntelScan,
} from '@/lib/threat-intel';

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

    const { rows, storageReady } = await getThreatIntelMatches({ activeOnly, limit });
    const enabledFeeds = resolveFeedSources();

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        feeds: {
          enabled: enabledFeeds.map((f) => ({ id: f.id, name: f.name, url: f.url, iocType: f.iocType })),
          available: CURATED_THREAT_FEEDS.map((f) => ({
            id: f.id,
            name: f.name,
            iocType: f.iocType,
            enabledByDefault: f.enabledByDefault,
          })),
          curatedIndicators: CURATED_THREAT_IOCS.length,
        },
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
    // Scan trigger mutates state (match rows, alerts) — always authenticated.
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const summary = await runThreatIntelScan();
    return NextResponse.json({ success: true, data: summary });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
