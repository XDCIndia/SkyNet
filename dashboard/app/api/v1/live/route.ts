/**
 * GET /api/v1/live (#1177)
 *
 * Liveness probe: the process answers. No DB, no network, no auth. A slow or
 * failed dependency must never restart the pod; that is /api/v1/ready's job
 * (it only removes the pod from service). /api/v1/health stays as is.
 */
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export function GET() {
  return NextResponse.json({ status: 'ok' });
}
