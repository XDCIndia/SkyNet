/**
 * GET/POST /api/v1/events/subscriptions
 *
 * Outbound event subscriptions (#755, Notify-style): users register a webhook
 * URL with event-type patterns ("alert.fired", "alert.*", "*") and optional
 * filters; matching events are delivered as signed webhooks via the durable
 * retry queue (#727).
 *
 * Auth required (#180): subscriptions expose delivery targets and signing
 * secrets. Reads return the URL reduced to host and the secret as a boolean;
 * the plaintext secret is returned exactly once, at creation.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createSubscription,
  listSubscriptions,
  assertSubscriptionInputValid,
  KNOWN_EVENT_TYPES,
} from '@/lib/event-subscriptions';

const FiltersSchema = z.object({
  severities: z.array(z.enum(['critical', 'warning', 'info'])).max(3).optional(),
  chainIds: z.array(z.number().int().positive()).max(50).optional(),
  nodeIds: z.array(z.string().min(1).max(200)).max(100).optional(),
}).strict();

const CreateSubscriptionSchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url(),
  eventTypes: z.array(z.string().min(1).max(100)).min(1).max(50),
  filters: FiltersSchema.optional(),
  isActive: z.boolean().default(true),
  secret: z.string().min(8).max(200).optional(),
});

async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const isActive = searchParams.get('isActive');

  try {
    const subscriptions = await listSubscriptions({
      isActive: isActive === null ? undefined : isActive === 'true',
    });
    return NextResponse.json({
      success: true,
      data: subscriptions,
      meta: { knownEventTypes: KNOWN_EVENT_TYPES },
    });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Event subscriptions are unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }
}

async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const validated = await validateBody(request, CreateSubscriptionSchema);
  assertSubscriptionInputValid(validated.url, validated.eventTypes);

  let created;
  try {
    created = await createSubscription(validated);
  } catch {
    return NextResponse.json(
      { success: false, error: 'Event subscriptions are unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        ...created.subscription,
        // Shown once — store it now; only the boolean survives in later reads.
        secret: created.secret,
      },
    },
    { status: 201 }
  );
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
