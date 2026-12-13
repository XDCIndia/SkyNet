/**
 * GET/POST /api/v1/security/disclosures
 *
 * Bug-bounty/disclosure feed (Issue #665).
 *
 * GET is public (same precedent as /api/v1/security/threat-intel) and
 * returns disclosure advisories observed on enabled feeds by the
 * DisclosureFeedMonitor job and stored in skynet.security_disclosures
 * (migration 207), plus the enabled/available feed status. When migration
 * 207 is not applied the route still resolves with storageReady:false and
 * an empty disclosure list.
 *
 * POST triggers an out-of-band feed scan (authenticated; mirrors the
 * manual scan triggers on other monitors).
 *
 * Query params:
 *   ?severity=SEV — filter by severity (critical|high|medium|low|info).
 *   ?limit=N      — max disclosures returned (1-1000, default 200).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  CURATED_DISCLOSURE_FEEDS,
  DISCLOSURE_SEVERITIES,
  getDisclosures,
  resolveDisclosureFeedSources,
  runDisclosureFeedScan,
  type DisclosureSeverity,
} from '@/lib/security-audit-registry';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = request.nextUrl;

    const severityParam = searchParams.get('severity');
    let severity: DisclosureSeverity | undefined;
    if (severityParam !== null) {
      if (!(DISCLOSURE_SEVERITIES as string[]).includes(severityParam)) {
        return NextResponse.json(
          { success: false, error: `Invalid severity filter (expected ${DISCLOSURE_SEVERITIES.join(' | ')})` },
          { status: 400 },
        );
      }
      severity = severityParam as DisclosureSeverity;
    }

    const limitParam = searchParams.get('limit');
    const limit = limitParam === null ? undefined : parseInt(limitParam, 10);
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 1000)) {
      return NextResponse.json(
        { success: false, error: 'Invalid limit filter (expected 1-1000)' },
        { status: 400 },
      );
    }

    const { rows, storageReady } = await getDisclosures({ severity, limit });
    const enabledFeeds = resolveDisclosureFeedSources();

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        feeds: {
          enabled: enabledFeeds.map((f) => ({ id: f.id, name: f.name, url: f.url })),
          available: CURATED_DISCLOSURE_FEEDS.map((f) => ({
            id: f.id,
            name: f.name,
            enabledByDefault: f.enabledByDefault,
          })),
        },
        disclosures: rows,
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
    // Scan trigger mutates state (disclosure rows, alerts) — always authenticated.
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const summary = await runDisclosureFeedScan();
    return NextResponse.json({ success: true, data: summary });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
