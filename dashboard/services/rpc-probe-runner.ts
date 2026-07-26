/**
 * RPC Probe Runner — Issue #491
 *
 * Periodically probes public XDC RPC endpoints (every 60s by default)
 * from this host and persists latency/height/error results via
 * lib/rpc-probes. Multi-region ready: run the same runner elsewhere with
 * a distinct RPC_PROBE_REGION to add vantage points.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { runProbeCycle, DEFAULT_PROBE_INTERVAL_MS } from '@/lib/rpc-probes';
import { reportJobRun } from '@/lib/job-monitor';

async function probeOnce(): Promise<void> {
  const results = await runProbeCycle({ queryFn: query as any, log: logger });
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    logger.warn('[RpcProbes] Probe cycle completed with failures', {
      total: results.length,
      failed: failed.length,
      failures: failed.map((f) => ({ endpoint: f.endpointUrl, error: f.error })),
    });
  } else {
    logger.info('[RpcProbes] Probe cycle completed', { total: results.length });
  }
}

// #375 — keep the timer handles so stopRpcProbeRunner() can actually clear
// them; previously they were created anonymously and could never be stopped.
let _bootTimer: NodeJS.Timeout | null = null;
let _probeTimer: NodeJS.Timeout | null = null;

// #375 — one tick wrapper that reports every cycle to the job monitor
// (state, watchdog heartbeat, consecutive-failure alert).
async function tick(): Promise<void> {
  try {
    await probeOnce();
    reportJobRun('RpcProbeRunner', true);
  } catch (err: any) {
    reportJobRun('RpcProbeRunner', false, err);
    logger.error(
      '[RpcProbes] Probe cycle error',
      err instanceof Error ? err : new Error(String(err))
    );
  }
}

export function startRpcProbeRunner(): void {
  if (_bootTimer || _probeTimer) return; // already running
  const intervalMs = Math.max(
    5_000,
    parseInt(process.env.RPC_PROBE_INTERVAL_MS || String(DEFAULT_PROBE_INTERVAL_MS), 10) ||
      DEFAULT_PROBE_INTERVAL_MS
  );
  logger.info(`[RpcProbes] Starting synthetic RPC probe runner (${intervalMs}ms interval)`);
  // Delay the first cycle slightly so DB pools are ready at startup.
  _bootTimer = setTimeout(() => {
    _bootTimer = null;
    void tick();
    _probeTimer = setInterval(() => void tick(), intervalMs);
  }, 10_000);
}

export function stopRpcProbeRunner(): void {
  if (_bootTimer) {
    clearTimeout(_bootTimer);
    _bootTimer = null;
  }
  if (_probeTimer) {
    clearInterval(_probeTimer);
    _probeTimer = null;
  }
  logger.info('[RpcProbes] Stopped');
}
