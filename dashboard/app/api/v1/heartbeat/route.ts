/**
 * Heartbeat Monitor Management — Issue #694
 *
 * GET  /api/v1/heartbeat — list monitors with computed health status.
 *                          Also evaluates the dead-man's-switch (raises
 *                          missed-ping alerts), matching the /api/v2/watchdog
 *                          pattern.
 * POST /api/v1/heartbeat — create a monitor; returns the plaintext push
 *                          token exactly once (only its hash is stored).
 *
 * Both require a valid API key. The push endpoint itself is
 * /api/v1/heartbeat/:token (token-authenticated, no API key needed).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  createMonitor,
  listMonitors,
  checkHeartbeatMonitors,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  MAX_GRACE_SECONDS,
  DEFAULT_GRACE_SECONDS,
} from '@/lib/heartbeat-monitors';
import { logger } from '@/lib/logger';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  try {
    // Evaluate first so the listing reflects just-raised/just-resolved alerts.
    const alerting = await checkHeartbeatMonitors();
    const monitors = await listMonitors();
    return NextResponse.json({
      success: true,
      data: { monitors, alerting, checkedAt: new Date().toISOString() },
    });
  } catch (error) {
    logger.error('[Heartbeat] Failed to list monitors', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to list heartbeat monitors', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: {
    name?: string;
    description?: string;
    expectedIntervalSeconds?: number;
    graceSeconds?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 200) {
    return NextResponse.json(
      { error: 'name is required (1-200 chars)', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const interval = Number(body.expectedIntervalSeconds);
  if (
    !Number.isInteger(interval) ||
    interval < MIN_INTERVAL_SECONDS ||
    interval > MAX_INTERVAL_SECONDS
  ) {
    return NextResponse.json(
      {
        error: `expectedIntervalSeconds must be an integer between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS}`,
        code: 'BAD_REQUEST',
      },
      { status: 400 }
    );
  }

  const grace = body.graceSeconds === undefined ? DEFAULT_GRACE_SECONDS : Number(body.graceSeconds);
  if (!Number.isInteger(grace) || grace < 0 || grace > MAX_GRACE_SECONDS) {
    return NextResponse.json(
      { error: `graceSeconds must be an integer between 0 and ${MAX_GRACE_SECONDS}`, code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  try {
    const { monitor, token } = await createMonitor({
      name,
      description: typeof body.description === 'string' ? body.description : undefined,
      expectedIntervalSeconds: interval,
      graceSeconds: grace,
    });

    return NextResponse.json(
      {
        success: true,
        data: {
          monitor,
          token,
          pingUrl: `/api/v1/heartbeat/${token}`,
          note: 'Store the token now — it is shown only once. Only its hash is kept.',
        },
      },
      { status: 201 }
    );
  } catch (error: any) {
    // Unique violation on name — the monitor already exists.
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: `A heartbeat monitor named "${name}" already exists`, code: 'CONFLICT' },
        { status: 409 }
      );
    }
    logger.error('[Heartbeat] Failed to create monitor', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to create heartbeat monitor', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
