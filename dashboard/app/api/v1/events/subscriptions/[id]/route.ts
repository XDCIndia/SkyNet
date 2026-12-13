/**
 * GET/PATCH/DELETE /api/v1/events/subscriptions/:id
 *
 * Manage one outbound event subscription (#755). Reads stay masked (URL →
 * host, secret → boolean); PATCH supports `rotateSecret: true`, returning the
 * new plaintext secret exactly once.
 *
 * Auth required (#180).
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  getSubscription,
  updateSubscription,
  deleteSubscription,
  maskSubscription,
  assertSubscriptionInputValid,
} from '@/lib/event-subscriptions';

const UpdateSubscriptionSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  url: z.string().url().optional(),
  eventTypes: z.array(z.string().min(1).max(100)).min(1).max(50).optional(),
  filters: z.object({
    severities: z.array(z.enum(['critical', 'warning', 'info'])).max(3).optional(),
    chainIds: z.array(z.number().int().positive()).max(50).optional(),
    nodeIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  }).strict().optional(),
  isActive: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
});

type RouteContext = { params: Promise<{ id: string }> };

function storageUnavailable() {
  return NextResponse.json(
    { success: false, error: 'Event subscriptions are unavailable', code: 'STORAGE_UNAVAILABLE' },
    { status: 503 }
  );
}

async function getHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { id } = await params;

  let subscription;
  try {
    subscription = await getSubscription(id);
  } catch {
    return storageUnavailable();
  }
  if (!subscription) {
    return NextResponse.json(
      { success: false, error: 'Subscription not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, data: maskSubscription(subscription) });
}

async function patchHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;
  const validated = await validateBody(request, UpdateSubscriptionSchema);

  // Validate only the dimensions being changed.
  if (validated.url !== undefined || validated.eventTypes !== undefined) {
    let url = validated.url;
    let eventTypes = validated.eventTypes;
    if (url === undefined || eventTypes === undefined) {
      const existing = await getSubscription(id).catch(() => null);
      if (!existing) {
        return NextResponse.json(
          { success: false, error: 'Subscription not found', code: 'NOT_FOUND' },
          { status: 404 }
        );
      }
      url = url ?? existing.url;
      eventTypes = eventTypes ?? existing.eventTypes;
    }
    assertSubscriptionInputValid(url, eventTypes);
  }

  let updated;
  try {
    updated = await updateSubscription(id, validated);
  } catch {
    return storageUnavailable();
  }
  if (!updated) {
    return NextResponse.json(
      { success: false, error: 'Subscription not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  return NextResponse.json({
    success: true,
    data: {
      ...updated.subscription,
      // Shown once on rotation — store it now.
      ...(updated.rotatedSecret !== undefined && { secret: updated.rotatedSecret }),
    },
  });
}

async function deleteHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;

  let deleted: boolean;
  try {
    deleted = await deleteSubscription(id);
  } catch {
    return storageUnavailable();
  }
  if (!deleted) {
    return NextResponse.json(
      { success: false, error: 'Subscription not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, message: 'Event subscription deleted' });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export exact-signature delegates instead (#658).
const wrappedGet = withErrorHandling(getHandler);
export const GET = (request: NextRequest, context: RouteContext) => wrappedGet(request, context);

const wrappedPatch = withErrorHandling(patchHandler);
export const PATCH = (request: NextRequest, context: RouteContext) => wrappedPatch(request, context);

const wrappedDelete = withErrorHandling(deleteHandler);
export const DELETE = (request: NextRequest, context: RouteContext) => wrappedDelete(request, context);
