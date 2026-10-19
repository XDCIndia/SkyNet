/**
 * GET/PATCH/DELETE /api/v1/replication/sinks/:id
 *
 * Manage one replication sink (#697). Reads stay masked (secrets reduced);
 * PATCH validates a new config against the sink's type before writing.
 * Deleting a sink stops future deliveries; objects/rows already delivered
 * to the external system are left in place.
 *
 * Auth required (#180).
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import {
  getSink,
  updateSink,
  deleteSink,
  maskSink,
  REPLICATION_DATASET_NAMES,
} from '@/lib/replication-sinks';

const UpdateSinkSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  config: z.record(z.unknown()).optional(),
  datasets: z.array(z.enum(['network_health', 'consensus_health'])).min(1).max(REPLICATION_DATASET_NAMES.length).optional(),
  isActive: z.boolean().optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

function storageUnavailable() {
  return NextResponse.json(
    { success: false, error: 'Replication sinks are unavailable', code: 'STORAGE_UNAVAILABLE' },
    { status: 503 }
  );
}

function notFound() {
  return NextResponse.json(
    { success: false, error: 'Replication sink not found', code: 'NOT_FOUND' },
    { status: 404 }
  );
}

async function getHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const { id } = await params;

  let sink;
  try {
    sink = await getSink(id);
  } catch {
    return storageUnavailable();
  }
  if (!sink) return notFound();

  return NextResponse.json({ success: true, data: maskSink(sink) });
}

async function patchHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;
  const validated = await validateBody(request, UpdateSinkSchema);

  let updated;
  try {
    updated = await updateSink(id, validated);
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    return storageUnavailable();
  }
  if (!updated) return notFound();

  return NextResponse.json({ success: true, data: updated });
}

async function deleteHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;

  let deleted: boolean;
  try {
    deleted = await deleteSink(id);
  } catch {
    return storageUnavailable();
  }
  if (!deleted) return notFound();

  return NextResponse.json({ success: true, message: 'Replication sink deleted' });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export exact-signature delegates instead (#658).
const wrappedGet = withErrorHandling(getHandler);
export const GET = (request: NextRequest, context: RouteContext) => wrappedGet(request, context);

const wrappedPatch = withErrorHandling(patchHandler);
export const PATCH = (request: NextRequest, context: RouteContext) => wrappedPatch(request, context);

const wrappedDelete = withErrorHandling(deleteHandler);
export const DELETE = (request: NextRequest, context: RouteContext) => wrappedDelete(request, context);
