/**
 * Single-SLA Report — Issue #435
 *
 * GET /api/v1/sla/:id/report?period_days=30&format=json|csv|pdf
 *
 * Generates an ad-hoc compliance report for one SLA over the trailing
 * period, persists it to skynet.sla_reports, and serves it as JSON or a
 * white-label CSV/PDF download. See report-shared.ts for details.
 */

import { NextRequest, NextResponse } from 'next/server';
import { handleReportRequest } from '../../report-shared';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: 'Invalid SLA id', code: 'BAD_REQUEST' }, { status: 400 });
  }
  return handleReportRequest(request, id);
}
