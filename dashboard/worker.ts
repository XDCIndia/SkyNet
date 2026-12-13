// Standalone background-jobs worker for XDC SkyNet (issue #167).
// Run with: npm run worker   (or: npx tsx worker.ts)
//
// Moves all scheduled background work out of the Next.js web process so a
// crash/OOM in either process no longer takes down the other:
//   kill the dashboard → cron jobs, alert engine, escalation keep running
//   kill the worker    → dashboard stays up, just no fresh background updates
//
// What runs here (services/background-jobs.ts):
//   alert engine, alert escalation, block-hash divergence detector/resolver,
//   node discovery, container health checker, invalid-ancestor detector,
//   stall predictor, sealing backfill, RPC probe runner, contract watches.
// The Telegram bot (services/chatops-bot.ts) is webhook-driven and stays in
// the web process; alert delivery is triggered by the alert engine and runs
// wherever the engine runs — i.e. here.
//
// Communication: the worker reads from and writes to the same Postgres as
// the web process; there is no direct web→worker RPC. Web-triggered work
// continues to flow through the database exactly as before.
//
// The web process runs NO jobs unless RUN_BACKGROUND_JOBS=true (#1095, see
// lib/server-init.ts). This entry point calls startBackgroundJobs() directly
// and does not read that flag, so a missing env can never stop worker jobs.
//
// Metrics: the same prom-client registry as the web process, exposed on
// WORKER_METRICS_PORT (default 9108) via lib/metrics-http.ts. Series carry
// the registry default label process="worker" (METRICS_PROCESS_LABEL) so
// Prometheus can distinguish web vs worker.

// Must run before lib/metrics builds its registry — the dynamic imports in
// main() are evaluated after this line, static imports would not be.
process.env.METRICS_PROCESS_LABEL = process.env.METRICS_PROCESS_LABEL || 'worker';

// =============================================================================
// Structured logging (JSON-lines, same shape as ws-server.ts)
// =============================================================================

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

function jsonLog(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-worker',
    message,
    ...context,
  };
  process.stdout.write(JSON.stringify(entry) + '\n');
}

// =============================================================================
// Configuration
// =============================================================================

const DATABASE_URL = process.env.DATABASE_URL;
const WORKER_METRICS_PORT = parseInt(process.env.WORKER_METRICS_PORT || '9108', 10);

async function main(): Promise<void> {
  if (!DATABASE_URL) {
    jsonLog('fatal', 'DATABASE_URL environment variable is required');
    process.exit(1);
  }

  // A rejected promise or thrown error inside a single job tick must never
  // take the worker down — and with this split it can no longer take the
  // dashboard down either. Log and keep the timers running.
  process.on('unhandledRejection', (reason) => {
    jsonLog('error', 'unhandled_rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });
  process.on('uncaughtException', (err) => {
    jsonLog('error', 'uncaught_exception', { error: err.message, stack: err.stack });
  });

  jsonLog('info', 'worker_starting', {
    metricsPort: WORKER_METRICS_PORT,
    db: (DATABASE_URL as string).replace(/:[^:@]+@/, ':***@'),
  });

  const { startBackgroundJobs, stopBackgroundJobs, getJobStatus } = await import('./services/background-jobs');
  const { startMetricsHttpServer } = await import('./lib/metrics-http');

  startBackgroundJobs();
  startMetricsHttpServer({ port: WORKER_METRICS_PORT, service: 'skynet-worker', log: jsonLog });

  jsonLog('info', 'worker_started', {
    jobs: getJobStatus().filter((j) => j.running).map((j) => j.name),
  });

  const shutdown = (signal: string) => {
    jsonLog('info', 'worker_shutdown', { signal });
    try {
      stopBackgroundJobs();
    } catch (err) {
      jsonLog('error', 'worker_shutdown_error', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Give the best-effort heartbeat write a moment to flush.
    setTimeout(() => process.exit(0), 250).unref?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  jsonLog('fatal', 'worker_start_failed', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
