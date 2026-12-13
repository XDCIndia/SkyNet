/**
 * GET/POST /api/v1/exports/snapshots
 *
 * Bulk historical exports (#697): daily CSV snapshots of SkyNet's
 * node-health and consensus history for community research.
 *
 * GET is public (same precedent as /api/v1/status — the data is aggregate
 * network telemetry already shown on the public status page) and lists the
 * generated snapshots with their SHA-256 and download URL.
 *
 * POST triggers an ad-hoc export for a given dataset + UTC date (backfill);
 * auth required since generation reads the full history and writes files.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  listSnapshots,
  generateDailySnapshot,
  toPublicSnapshot,
  MAX_EXPORT_LIMIT,
} from '@/lib/historical-exports';
import { REPLICATION_DATASET_NAMES } from '@/lib/replication-sinks';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const GenerateSnapshotSchema = z.object({
  dataset: z.enum(['network_health', 'consensus_health']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be yyyy-mm-dd'),
});

function storageUnavailable() {
  return NextResponse.json(
    { success: false, error: 'Historical exports are unavailable', code: 'STORAGE_UNAVAILABLE' },
    { status: 503 }
  );
}

async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const dataset = searchParams.get('dataset') ?? undefined;
  if (dataset && !REPLICATION_DATASET_NAMES.includes(dataset as any)) {
    return NextResponse.json(
      { success: false, error: `Unknown dataset "${dataset}"`, code: 'UNKNOWN_DATASET' },
      { status: 400 }
    );
  }
  const limitParam = searchParams.get('limit');
  const limit = limitParam ? Number(limitParam) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXPORT_LIMIT)) {
    return NextResponse.json(
      { success: false, error: `limit must be an integer between 1 and ${MAX_EXPORT_LIMIT}`, code: 'INVALID_LIMIT' },
      { status: 400 }
    );
  }

  try {
    const snapshots = await listSnapshots({ dataset, limit });
    return NextResponse.json({
      success: true,
      data: snapshots.map(toPublicSnapshot),
      meta: { datasets: REPLICATION_DATASET_NAMES },
    });
  } catch {
    return storageUnavailable();
  }
}

async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, GenerateSnapshotSchema);

  try {
    const snapshot = await generateDailySnapshot(validated.dataset, validated.date);
    return NextResponse.json({ success: true, data: snapshot }, { status: 201 });
  } catch {
    return storageUnavailable();
  }
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
