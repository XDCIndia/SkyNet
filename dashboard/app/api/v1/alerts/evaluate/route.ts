import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { runAlertEngine } from '@/lib/alert-engine';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/alerts/evaluate
 * Trigger alert rule evaluation (can be called by heartbeat/cron).
 * #498 — delegates to the single canonical engine in lib/alert-engine.ts;
 * the inline rule-evaluation SQL that used to live here was removed.
 * Requires authentication (#232): unauthenticated access allowed arbitrary
 * rule evaluation trigger and used a hardcoded leaked DB password as fallback.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const summary = await runAlertEngine();

  return NextResponse.json({
    success: true,
    data: {
      evaluated: summary.rulesEvaluated,
      totalNewAlerts: summary.totalNewAlerts,
      resolved: summary.resolved,
      results: summary.results,
    },
  });
}

/**
 * GET /api/v1/alerts/evaluate
 * Alias of POST for cron/heartbeat compatibility.
 * Requires authentication (#232).
 */
async function getHandler(request: NextRequest) {
  return postHandler(request);
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
