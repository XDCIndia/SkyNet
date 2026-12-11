/**
 * POST /api/v2/telemetry/push — Issue #63
 * Unified telemetry push endpoint.
 *
 * #535: authenticated — this route rewrites live node state (block height,
 * sync status, liveness) and was previously anonymous: anyone could mask
 * outages or fabricate liveness for any node by its public name. Node keys
 * (metrics permission) may only write their own node; master keys bypass.
 *
 * #732: idempotent + bounded — deliveries carry a client `Idempotency-Key`
 * header or a derived dedup key, so retries/dual-writes collapse to one
 * stored row (200, `duplicate: true`); per-API-key quotas on samples/sec
 * and active series reject with 429 `QUOTA_EXCEEDED` without affecting
 * other keys. Usage is visible at GET /api/v2/telemetry/usage.
 */

import { NextRequest, NextResponse } from 'next/server';
import { normaliseTelemetry, persistTelemetry } from '@/services/unified-telemetry';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  fingerprintApiKey,
  resolveIdempotencyKey,
  recordIdempotencyKey,
  checkIngestionQuota,
  recordIngestDuplicate,
  getIngestionLimits,
  getIngestionUsage,
} from '@/lib/ingestion-guard';
import {
  recordIngestDuplicateDelivery,
  recordIngestQuotaRejection,
  setIngestActiveSeries,
} from '@/lib/metrics';

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, 'metrics')) {
    return forbiddenResponse('metrics permission required');
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Optional node ID override from header or query param
  const overrideNodeId =
    req.nextUrl.searchParams.get('nodeId') ??
    req.headers.get('x-node-id') ??
    undefined;

  try {
    const payload = normaliseTelemetry(body, overrideNodeId);

    // #535/#552: node-ownership check — a node-specific key must only write
    // its own node's state. Deterministic post-035: match the KEY's node id
    // directly (a name may exist on multiple chains; rows[0] of an unordered
    // OR-query proved ownership of *some* row, not the one being written).
    if (auth.nodeId && !auth.permissions?.includes('*')) {
      const owner = await query(
        'SELECT 1 FROM skynet.nodes WHERE id = $2 AND (id::text = $1 OR name = $1) LIMIT 1',
        [payload.nodeId, auth.nodeId]
      );
      if ((owner.rowCount ?? 0) === 0) {
        logger.warn('[UnifiedTelemetry] Auth fail: key does not own target node', {
          keyNodeId: auth.nodeId,
          targetNode: payload.nodeId,
        });
        return forbiddenResponse('API key does not belong to this node');
      }
    }

    // #732: per-API-key quotas (samples/sec + active series), bucketed by a
    // non-reversible fingerprint of the bearer token. A rejection here never
    // touches other keys' state.
    const token = req.headers.get('authorization')!.split(' ')[1] ?? '';
    const keyFingerprint = fingerprintApiKey(token);
    const quota = checkIngestionQuota(keyFingerprint, payload.nodeId);
    if (!quota.ok) {
      recordIngestQuotaRejection(quota.reason!);
      logger.warn('[UnifiedTelemetry] Quota exceeded', {
        keyFingerprint,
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

    // #732: idempotency — client-supplied Idempotency-Key wins, otherwise a
    // key is derived from node + block + time window. A repeat delivery is
    // acknowledged without storing the sample again (exactly-once storage).
    const limits = getIngestionLimits();
    const { key: idempotencyKey, source: idempotencySource } = resolveIdempotencyKey(
      req.headers.get('idempotency-key') ?? req.headers.get('x-idempotency-key'),
      payload,
      limits.dedupWindowSeconds
    );
    const isFirstDelivery = await recordIdempotencyKey(idempotencyKey, keyFingerprint, payload.nodeId);
    if (!isFirstDelivery) {
      recordIngestDuplicate(keyFingerprint);
      recordIngestDuplicateDelivery();
      logger.debug('[UnifiedTelemetry] Duplicate delivery collapsed', {
        keyFingerprint,
        idempotencySource,
        nodeId: payload.nodeId,
      });
      return NextResponse.json({
        ok: true,
        duplicate: true,
        code: 'DUPLICATE_DELIVERY',
        nodeId: payload.nodeId,
      });
    }

    logger.debug('[UnifiedTelemetry] Processing push', {
      nodeId: payload.nodeId,
      clientType: payload.clientType,
      blockHeight: payload.blockHeight,
    });
    const matched = await persistTelemetry(payload);
    if (matched === 0) {
      // #552: unknown node, or a name that exists on multiple chains (the
      // #544 ambiguity guard refuses to pick one). Previously this silently
      // returned ok:true — surface it honestly.
      return NextResponse.json(
        { error: 'Node unknown or ambiguous — push with the node UUID', code: 'NODE_UNRESOLVED' },
        { status: 409 }
      );
    }

    // #732: per-key usage visibility (also exposed at GET .../telemetry/usage)
    const usage = getIngestionUsage(keyFingerprint)[0];
    if (usage) setIngestActiveSeries(keyFingerprint, usage.activeSeries);

    return NextResponse.json({
      ok: true,
      nodeId: payload.nodeId,
      clientType: payload.clientType,
      blockHeight: payload.blockHeight,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? 'Internal error' }, { status: 500 });
  }
}
