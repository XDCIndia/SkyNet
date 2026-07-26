/**
 * Heartbeat Push Endpoint — Issue #694: dead-man's-switch for cron jobs
 *
 * GET|POST /api/v1/heartbeat/:token — record a ping for the monitor owning
 * the token. Intentionally unauthenticated: the 256-bit token in the path
 * IS the credential (same model as healthchecks.io), so a bare curl from a
 * cron job needs no API key provisioning. Unknown tokens get the same 404
 * as malformed ones — the endpoint never reveals whether a token exists.
 *
 * Operators create monitors via POST /api/v1/heartbeat (authenticated) and
 * wire the returned URL into their cron jobs; see scripts/backup-restore.sh
 * and scripts/data-retention.sh for the SKYNET_HEARTBEAT_URL pattern.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  recordPing,
  HEARTBEAT_TOKEN_PATTERN,
} from '@/lib/heartbeat-monitors';
import { logger } from '@/lib/logger';

async function handlePing(
  _request: NextRequest,
  params: Promise<{ token: string }>
): Promise<NextResponse> {
  const { token } = await params;

  // Validate format before touching the DB — junk tokens must not become a
  // query-amplification vector on a public endpoint.
  if (!HEARTBEAT_TOKEN_PATTERN.test(token)) {
    return NextResponse.json(
      { error: 'Unknown heartbeat token', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  try {
    const ping = await recordPing(token);
    if (!ping) {
      return NextResponse.json(
        { error: 'Unknown heartbeat token', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }

    logger.debug('[Heartbeat] Ping recorded', { monitor: ping.name });
    return NextResponse.json({
      ok: true,
      name: ping.name,
      pingAt: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('[Heartbeat] Failed to record ping', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to record ping', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  return handlePing(request, params);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  return handlePing(request, params);
}
