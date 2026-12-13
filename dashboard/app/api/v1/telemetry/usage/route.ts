/**
 * GET /api/v2/telemetry/usage — per-API-key ingestion usage (#732)
 *
 * Exposes the per-tenant quota state enforced on POST /api/v2/telemetry/push:
 * active series, trailing samples/sec, and lifetime accepted / rejected /
 * duplicate counters per API-key fingerprint (raw keys are never exposed).
 *
 * Node-scoped keys see only their own row; master keys see every key.
 * Counters are process-local (the authoritative dedup record is
 * skynet.ingestion_idempotency, migration 148); Prometheus gets the same
 * signal via skynet_ingest_active_series and
 * skynet_ingest_quota_rejections_total.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import {
  fingerprintApiKey,
  getIngestionLimits,
  getIngestionUsage,
} from '@/lib/ingestion-guard';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const token = req.headers.get('authorization')!.split(' ')[1] ?? '';
  const fingerprint = fingerprintApiKey(token);
  const isMaster = auth.permissions?.includes('*') ?? false;

  return NextResponse.json({
    success: true,
    data: {
      keys: getIngestionUsage(isMaster ? undefined : fingerprint),
      limits: getIngestionLimits(),
    },
  });
}
