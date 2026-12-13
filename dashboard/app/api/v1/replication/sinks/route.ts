/**
 * GET/POST /api/v1/replication/sinks
 *
 * Data replication sinks (#697): operators register external targets (S3 /
 * S3-compatible, Postgres, signed HTTP webhook, Kafka via REST proxy) that receive SkyNet's node-health and consensus
 * history. The ReplicationRelay job streams new rows per sink using
 * per-dataset checkpoints; daily bulk exports are mirrored to S3 sinks.
 *
 * Auth required (#180): sink configs carry credentials. Reads mask secrets
 * (S3 access key reduced to its last 4 chars, secret key to a boolean;
 * Postgres DSN password masked).
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createSink,
  listSinks,
  REPLICATION_DATASET_NAMES,
} from '@/lib/replication-sinks';

const DatasetEnum = z.enum(['network_health', 'consensus_health']);

const CreateSinkSchema = z.object({
  name: z.string().min(1).max(100),
  type: z.enum(['s3', 'postgres', 'http', 'kafka']),
  config: z.record(z.unknown()),
  datasets: z.array(DatasetEnum).min(1).max(REPLICATION_DATASET_NAMES.length).optional(),
  isActive: z.boolean().default(true),
});

function storageUnavailable() {
  return NextResponse.json(
    { success: false, error: 'Replication sinks are unavailable', code: 'STORAGE_UNAVAILABLE' },
    { status: 503 }
  );
}

async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const isActive = searchParams.get('isActive');

  try {
    const sinks = await listSinks({
      isActive: isActive === null ? undefined : isActive === 'true',
    });
    return NextResponse.json({
      success: true,
      data: sinks,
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

  const validated = await validateBody(request, CreateSinkSchema);

  try {
    const sink = await createSink(validated);
    return NextResponse.json({ success: true, data: sink }, { status: 201 });
  } catch (err) {
    // Validation errors from assertSinkConfigValid are handled by
    // withErrorHandling; anything else here is storage.
    if (err instanceof ValidationError) throw err;
    return storageUnavailable();
  }
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
