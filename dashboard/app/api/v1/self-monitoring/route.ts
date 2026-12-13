import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { buildSelfMonitoringSnapshot } from '@/lib/self-monitor';

/**
 * GET /api/v1/self-monitoring
 * Issue #690 — who watches the watcher.
 *
 * Meta-monitoring snapshot of SkyNet itself: ingestor lag vs wall-clock,
 * WebSocket queue depth, collector DB write latency, collector error rates,
 * and per-RPC-endpoint probe health. Backs the SelfMonitoringPanel
 * dashboard component.
 *
 * Samples come from skynet.self_metrics (migration 143), written by the
 * collector and the standalone ws-server; `storageReady: false` means the
 * migration has not been applied yet.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const snapshot = await buildSelfMonitoringSnapshot();

    return NextResponse.json({
      success: true,
      data: snapshot,
    });
  } catch (error: any) {
    console.error('Error building self-monitoring snapshot:', error);
    return NextResponse.json(
      { error: 'Failed to build self-monitoring snapshot', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
