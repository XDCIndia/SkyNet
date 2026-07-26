/**
 * Consolidated Fleet SLA Report — Issue #435
 *
 * GET /api/v1/sla/report?period_days=30&format=json|csv|pdf
 *
 * Generates an ad-hoc compliance report covering every enabled SLA
 * definition, persists it (sla_id NULL), and serves it as JSON or a
 * white-label CSV/PDF download. Static segment — takes precedence over
 * /api/v1/sla/[id]. See report-shared.ts for details.
 */

import { NextRequest, NextResponse } from 'next/server';
import { handleReportRequest } from '../report-shared';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleReportRequest(request, null);
}
