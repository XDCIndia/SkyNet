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

async function probeOnce(): Promise<void> {
  try {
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
  } catch (err: any) {
    logger.error(
      '[RpcProbes] Probe cycle error',
      err instanceof Error ? err : new Error(String(err))
    );
  }
}

export function startRpcProbeRunner(): void {
  const intervalMs = Math.max(
    5_000,
    parseInt(process.env.RPC_PROBE_INTERVAL_MS || String(DEFAULT_PROBE_INTERVAL_MS), 10) ||
      DEFAULT_PROBE_INTERVAL_MS
  );
  logger.info(`[RpcProbes] Starting synthetic RPC probe runner (${intervalMs}ms interval)`);
  // Delay the first cycle slightly so DB pools are ready at startup.
  setTimeout(() => {
    probeOnce();
    setInterval(probeOnce, intervalMs);
  }, 10_000);
}
