/**
 * Cron endpoint: metric-ingest data-quality audit — Issue #685
 *
 * Runs one runIngestAudit() pass: silent-node detection, metric gap and
 * out-of-order arrival detection, and cardinality guards. Findings are
 * persisted to skynet.ingest_audit_findings (migration 190) and deduped
 * alerts (rule_type 'ingest_audit') are fired / auto-resolved. The same pass
 * runs in-process as the IngestAuditJob background job every
 * INGEST_AUDIT_INTERVAL_MS (default 5 min); this endpoint exists for
 * external schedulers and manual checks, e.g.:
 *
 *   curl -X POST https://<skynet-host>/api/cron/ingest-audit \
 *     -H "Authorization: Bearer $CRON_SECRET"
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { query } from '@/lib/db';
import { runIngestAudit } from '@/lib/ingest-audit';

function isAuthorized(request: NextRequest): boolean {
  // Fail closed when unset (#536 pattern): `Bearer ${undefined}` must never
  // authenticate.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authBuf = Buffer.from(request.headers.get('authorization') ?? '');
  const expectedBuf = Buffer.from(`Bearer ${cronSecret}`);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!process.env.CRON_SECRET) {
    console.error('[Cron IngestAudit] CRON_SECRET not configured — refusing to run');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await runIngestAudit(query);
    return NextResponse.json({
      success: true,
      checkedAt: result.checkedAt,
      findings: result.findings.length,
      findingsByKind: result.findings.reduce<Record<string, number>>((acc, f) => {
        acc[f.kind] = (acc[f.kind] ?? 0) + 1;
        return acc;
      }, {}),
      persisted: result.persisted,
      alertsFired: result.alertsFired,
      alertsResolved: result.alertsResolved,
    });
  } catch (error: any) {
    console.error('[Cron IngestAudit Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
