/**
 * Shared handler for SLA report generation + export — Issue #435.
 *
 * Used by /api/v1/sla/[id]/report (single SLA) and /api/v1/sla/report
 * (consolidated fleet). Query params:
 *   period_days — trailing window in days (default 30, 1..366)
 *   format      — json (default) | csv | pdf
 *
 * CSV/PDF exports are white-label (branding from getReportBranding()) and
 * both generation and export are appended to the compliance audit trail.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  generateReport,
  buildReportCsv,
  buildReportPdf,
  type StoredReport,
} from '@/lib/sla';
import { logAction } from '@/services/compliance-log';
import { logger } from '@/lib/logger';

const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 366;

function filenameFor(report: StoredReport, ext: string): string {
  const scope = report.slaId == null ? 'fleet' : `sla-${report.slaId}`;
  const date = report.periodEnd.slice(0, 10);
  return `sla-report-${scope}-${date}.${ext}`;
}

export async function handleReportRequest(
  request: NextRequest,
  slaId: number | null
): Promise<NextResponse> {
  // Dashboard reads (browser, no Authorization header) are allowed; anything
  // presenting credentials must authenticate.
  let actor = 'dashboard';
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    actor = auth.nodeId ?? 'api-key';
  }

  const url = new URL(request.url);
  const format = (url.searchParams.get('format') ?? 'json').toLowerCase();
  if (!['json', 'csv', 'pdf'].includes(format)) {
    return NextResponse.json(
      { error: 'format must be one of: json, csv, pdf', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const rawDays = url.searchParams.get('period_days');
  const periodDays = rawDays == null ? DEFAULT_PERIOD_DAYS : Number(rawDays);
  if (!Number.isInteger(periodDays) || periodDays < 1 || periodDays > MAX_PERIOD_DAYS) {
    return NextResponse.json(
      { error: `period_days must be an integer between 1 and ${MAX_PERIOD_DAYS}`, code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const periodEnd = new Date();
  const periodStart = new Date(periodEnd.getTime() - periodDays * 24 * 3600 * 1000);

  try {
    const report = await generateReport(slaId, periodStart, periodEnd, 'ad_hoc');

    await logAction({
      actor,
      action: 'sla_report_generated',
      resourceType: 'sla_report',
      resourceId: String(report.id),
      details: { slaId, periodDays, scope: report.summary.scope },
    });

    if (format === 'json') {
      return NextResponse.json({ success: true, data: { report } });
    }

    await logAction({
      actor,
      action: 'sla_report_exported',
      resourceType: 'sla_report',
      resourceId: String(report.id),
      details: { slaId, format },
    });

    if (format === 'csv') {
      return new NextResponse(buildReportCsv(report.summary), {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filenameFor(report, 'csv')}"`,
        },
      });
    }

    const pdf = buildReportPdf(report.summary);
    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filenameFor(report, 'pdf')}"`,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('not found')) {
      return NextResponse.json({ error: 'SLA not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    logger.error('[SLA] Report generation failed', { slaId, error: message });
    return NextResponse.json(
      { error: 'Failed to generate SLA report', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
