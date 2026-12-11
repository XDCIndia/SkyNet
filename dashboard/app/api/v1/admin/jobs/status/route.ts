/**
 * GET /api/v1/admin/jobs/status
 *
 * Issue #375: exposes the runtime execution state of all background jobs
 * (last run, last success, last failure, consecutive failures, running).
 * Requires admin or API-key auth.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getJobStatus } from '@/services/background-jobs';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  try {
    const jobs = getJobStatus();
    return NextResponse.json({
      success: true,
      jobs,
      generatedAt: new Date().toISOString(),
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? String(err) },
      { status: 500 }
    );
  }
}
