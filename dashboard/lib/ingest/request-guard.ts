/**
 * lib/ingest/request-guard.ts — shared auth + quota for metrics ingestion (#634)
 *
 * Both client-native ingestion endpoints (OTLP and Prometheus remote-write)
 * authenticate with the existing API keys (`skynet.api_keys` / API_KEYS env)
 * and require the `metrics:write` scope (the legacy `metrics` permission is
 * accepted as equivalent so existing node keys keep working). Per-key rate
 * limiting and cardinality caps reuse the #732 ingestion guard: batches are
 * bucketed by the same SHA-256 key fingerprint, so a runaway exporter on one
 * key never affects other keys.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  hasPermission,
  unauthorizedResponse,
  forbiddenResponse,
  type AuthResult,
} from '@/lib/auth';
import { fingerprintApiKey, checkIngestionQuota } from '@/lib/ingestion-guard';
import { getMaxSamplesPerBatch } from './metric-map';
import { recordIngestQuotaRejection } from '@/lib/metrics';
import { logger } from '@/lib/logger';

export interface IngestAuth {
  auth: AuthResult;
  keyFingerprint: string;
}

/** Authenticate + authorise a metrics-ingestion request. */
export async function authenticateIngest(
  req: NextRequest
): Promise<{ ok: true; ctx: IngestAuth } | { ok: false; res: NextResponse }> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) return { ok: false, res: unauthorizedResponse(auth.error) };
  if (!hasPermission(auth, 'metrics:write') && !hasPermission(auth, 'metrics')) {
    return { ok: false, res: forbiddenResponse('metrics:write scope required') };
  }
  const token = req.headers.get('authorization')?.split(' ')[1] ?? '';
  return { ok: true, ctx: { auth, keyFingerprint: fingerprintApiKey(token) } };
}

/**
 * Enforce the per-batch cardinality cap and the per-key quota for one batch.
 * `seriesId` identifies the bounded stream (e.g. `otlp:<node>`), not the
 * unbounded per-metric series — per-metric cardinality is controlled by the
 * curated map's drop policy.
 */
export function enforceIngestLimits(
  ctx: IngestAuth,
  seriesId: string,
  sampleCount: number
): NextResponse | null {
  return enforceBatchCap(ctx, sampleCount) ?? enforceKeyQuota(ctx, seriesId);
}

/** Per-batch cardinality cap only (cheap; no quota token consumed). */
export function enforceBatchCap(ctx: IngestAuth, sampleCount: number): NextResponse | null {
  const maxBatch = getMaxSamplesPerBatch();
  if (sampleCount > maxBatch) {
    logger.warn('[MetricsIngest] Batch cardinality cap exceeded', {
      keyFingerprint: ctx.keyFingerprint,
      sampleCount,
      limit: maxBatch,
    });
    return NextResponse.json(
      {
        error: `Batch too large: ${sampleCount} samples (limit ${maxBatch})`,
        code: 'BATCH_TOO_LARGE',
        limit: maxBatch,
      },
      { status: 413 }
    );
  }
  return null;
}

/** Per-key rate/series quota only; does not need the sample count. */
export function enforceKeyQuota(ctx: IngestAuth, seriesId: string): NextResponse | null {
  const quota = checkIngestionQuota(ctx.keyFingerprint, seriesId);
  if (!quota.ok) {
    recordIngestQuotaRejection(quota.reason!);
    logger.warn('[MetricsIngest] Quota exceeded', {
      keyFingerprint: ctx.keyFingerprint,
      reason: quota.reason,
      limit: quota.limit,
    });
    return NextResponse.json(
      {
        error: `Ingestion quota exceeded: ${quota.reason} (limit ${quota.limit})`,
        code: 'QUOTA_EXCEEDED',
        reason: quota.reason,
        limit: quota.limit,
        current: quota.current,
      },
      { status: 429 }
    );
  }
  return null;
}
