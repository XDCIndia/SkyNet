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
import { getPool } from '@/lib/db';
import { getClientIP } from '@/lib/rate-limiter';
import { checkDenylist } from './denylist';
import { getSigningState } from './signing-state';
import crypto from 'crypto';

export interface IngestAuth {
  auth: AuthResult;
  keyFingerprint: string;
}

/**
 * #1141: reject denylisted IPs / node IDs with 403 before the body is parsed.
 * Fails open (the loader swallows DB errors).
 */
export async function denylistRejection(req: NextRequest, nodeId?: string): Promise<NextResponse | null> {
  const hit = await checkDenylist(getPool(), { ip: getClientIP(req), nodeId });
  if (!hit) return null;
  return NextResponse.json({ error: 'Forbidden', code: 'INGEST_DENYLISTED' }, { status: 403 });
}

// ── #1152: opt-in HMAC request signing ────────────────────────────────────────
// Signature = HMAC-SHA256(secret, `${METHOD}\n${path}\n${timestamp}\n${sha256hex(body)}`),
// hex, optional `sha256=` prefix. Timestamp is unix seconds, +/- 5 minutes.
// Opt-in per API key: a key without signing_secret keeps working bearer-only;
// a key with require_signature=true must sign. Unsigned requests from a key
// that has a secret but is not flagged are still accepted (fleet migration).
export const SIGNATURE_WINDOW_SEC = 300;
export { resetSigningCache } from './signing-state';
export function signIngestRequest(secret: string, method: string, path: string, ts: string, body: Uint8Array): string {
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  return crypto.createHmac('sha256', secret).update(`${method.toUpperCase()}\n${path}\n${ts}\n${bodyHash}`).digest('hex');
}

/** Pure verifier. Returns null when valid, else a short reason. */
export function verifySignature(
  secret: string,
  p: { method: string; path: string; ts: string | null; sig: string | null; body: Uint8Array; nowSec?: number },
): string | null {
  if (!p.ts || !p.sig) return 'missing signature headers';
  const t = Number(p.ts);
  const now = p.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(t) || Math.abs(now - t) > SIGNATURE_WINDOW_SEC) return 'timestamp outside replay window';
  const expected = Buffer.from(signIngestRequest(secret, p.method, p.path, p.ts, p.body), 'hex');
  const got = Buffer.from(p.sig.replace(/^sha256=/i, ''), 'hex');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return 'bad signature';
  return null;
}

/** 401 when the request's key requires/uses a signature and it does not verify; null otherwise. */
export async function signatureRejection(req: NextRequest): Promise<NextResponse | null> {
  const token = req.headers.get('authorization')?.split(' ')[1] ?? '';
  if (!token) return null;
  const st = await getSigningState(token);
  const ts = req.headers.get('x-skynet-timestamp');
  const sig = req.headers.get('x-skynet-signature');
  if (!st.secret) {
    if (st.required) return NextResponse.json({ error: 'Signature required', code: 'SIGNATURE_INVALID' }, { status: 401 });
    return null;
  }
  if (!st.required && !sig && !ts) return null; // opt-in: unsigned still ok until flagged
  const body = new Uint8Array(await req.clone().arrayBuffer());
  const why = verifySignature(st.secret, { method: req.method, path: new URL(req.url).pathname, ts, sig, body });
  if (!why) return null;
  logger.warn('[MetricsIngest] Signature rejected', { reason: why });
  return NextResponse.json({ error: `Signature invalid: ${why}`, code: 'SIGNATURE_INVALID' }, { status: 401 });
}

/** Authenticate + authorise a metrics-ingestion request. */
export async function authenticateIngest(
  req: NextRequest
): Promise<{ ok: true; ctx: IngestAuth } | { ok: false; res: NextResponse }> {
  const denied = await denylistRejection(req);
  if (denied) return { ok: false, res: denied };
  const auth = await authenticateRequest(req);
  if (!auth.valid) return { ok: false, res: unauthorizedResponse(auth.error) };
  const deniedNode = auth.nodeId ? await denylistRejection(req, auth.nodeId) : null;
  if (deniedNode) return { ok: false, res: deniedNode };
  const badSig = await signatureRejection(req);
  if (badSig) return { ok: false, res: badSig };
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
