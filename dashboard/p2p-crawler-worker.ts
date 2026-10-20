// Standalone P2P census crawler worker for XDC SkyNet (issue #489).
// Run with: npx tsx p2p-crawler-worker.ts
//
// Sends discv4 ping/pong liveness probes to XDC mainnet endpoints (bootnodes
// + fleet-reported peers + previously discovered peers) and records results
// into skynet.p2p_peers (migration 115). Runs one cycle immediately, then
// every P2P_CRAWL_INTERVAL_MS (default 5 min). Errors inside a cycle never
// kill the process — the timer keeps running.

import { Pool } from 'pg';
import { runCrawlCycle, type LogFn } from './lib/p2p-crawler';

// =============================================================================
// Configuration
// =============================================================================

const DATABASE_URL = process.env.DATABASE_URL;
const INTERVAL_MS = parseInt(process.env.P2P_CRAWL_INTERVAL_MS || '300000'); // 5 min
const MAX_CANDIDATES = parseInt(process.env.P2P_CRAWL_MAX_CANDIDATES || '250');
const SEND_INTERVAL_MS = parseInt(process.env.P2P_CRAWL_SEND_INTERVAL_MS || '50');
const PONG_WAIT_MS = parseInt(process.env.P2P_CRAWL_PONG_WAIT_MS || '5000');
const LISTEN_PORT = parseInt(process.env.P2P_CRAWL_LISTEN_PORT || '0'); // 0 = ephemeral
const MAX_IN_FLIGHT = parseInt(process.env.P2P_CRAWL_MAX_IN_FLIGHT || '50');
const BOOTNODE_NETWORK = process.env.P2P_CRAWL_NETWORK || 'mainnet';
const BOOTNODES = process.env.XDC_BOOTNODES
  ? process.env.XDC_BOOTNODES.split(',').map((s) => s.trim()).filter(Boolean)
  : undefined;

// =============================================================================
// Structured logging (JSON-lines, same shape as ws-server.ts)
// =============================================================================

const log: LogFn = (level, message, context) => {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-p2p-crawler',
    message,
    ...context,
  };
  process.stdout.write(JSON.stringify(entry) + '\n');
};

if (!DATABASE_URL) {
  log('error', 'DATABASE_URL environment variable is required');
  process.exit(1);
}

// =============================================================================
// Database pool
// =============================================================================

const pool = new Pool({
  connectionString: DATABASE_URL as string,
  max: 3,
  idleTimeoutMillis: 30_000,
});

// Idle-client errors would otherwise be unhandled and crash the process.
pool.on('error', (err) => {
  log('error', 'p2p_crawler_pool_error', { error: err.message });
});

// =============================================================================
// Main loop
// =============================================================================

let running = false;

async function tick(): Promise<void> {
  if (running) return; // previous cycle still in flight
  running = true;
  try {
    await runCrawlCycle(
      pool,
      {
        bootnodes: BOOTNODES,
        maxCandidates: MAX_CANDIDATES,
        sendIntervalMs: SEND_INTERVAL_MS,
        pongWaitMs: PONG_WAIT_MS,
        listenPort: LISTEN_PORT,
        maxInFlight: MAX_IN_FLIGHT,
        bootnodeNetwork: BOOTNODE_NETWORK,
      },
      log,
    );
  } catch (err) {
    // runCrawlCycle never throws by contract; belt-and-braces anyway.
    log('error', 'p2p_crawler_unexpected', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    running = false;
  }
}

const timer = setInterval(() => {
  tick().catch(() => {});
}, INTERVAL_MS);

log('info', 'p2p_crawler_started', {
  intervalMs: INTERVAL_MS,
  maxCandidates: MAX_CANDIDATES,
  sendIntervalMs: SEND_INTERVAL_MS,
  bootnodeOverride: BOOTNODES ? BOOTNODES.length : 0,
  db: (DATABASE_URL as string).replace(/:[^:@]+@/, ':***@'),
});

tick().catch(() => {}); // first cycle immediately

// ── Graceful shutdown ─────────────────────────────────────────────────────────
const shutdown = (signal: string): void => {
  log('info', 'p2p_crawler_shutdown', { signal });
  clearInterval(timer);
  pool.end().then(() => process.exit(0)).catch(() => process.exit(1));
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
