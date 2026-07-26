// Standalone geo-enrichment worker for XDC SkyNet.
// Run with: npx tsx geo-enrich-worker.ts
//
// Resolves skynet.nodes.node_ip → location_* + asn/hosting_provider via
// ip-api.com so ethstats-fed nodes show up on the dashboard map and feed the
// hosting/ASN concentration analytics (issue #644). Runs one cycle
// immediately, then every GEO_ENRICH_INTERVAL_MS (default 15 min). Errors
// inside a cycle never kill the process — the timer keeps running.

import { Pool } from 'pg';
import { runGeoEnrichCycle, type GeoResult } from './lib/geo-enrich';

// =============================================================================
// Configuration
// =============================================================================

const DATABASE_URL = process.env.DATABASE_URL;
const INTERVAL_MS = parseInt(process.env.GEO_ENRICH_INTERVAL_MS || '900000'); // 15 min

// =============================================================================
// Structured logging (JSON-lines, same shape as ws-server.ts)
// =============================================================================

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

function jsonLog(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: 'skynet-geo-enrich',
    message,
    ...context,
  };
  process.stdout.write(JSON.stringify(entry) + '\n');
}

if (!DATABASE_URL) {
  jsonLog('fatal', 'DATABASE_URL environment variable is required');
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
  jsonLog('error', 'geo_enrich_pool_error', { error: err.message });
});

// Shared IP → geo cache across cycles (ip-api results are stable).
const geoCache = new Map<string, GeoResult | null>();

// =============================================================================
// Main loop
// =============================================================================

let running = false;

async function tick(): Promise<void> {
  if (running) return; // previous cycle still in flight
  running = true;
  try {
    await runGeoEnrichCycle(pool, { cache: geoCache, log: jsonLog });
  } catch (err) {
    // runGeoEnrichCycle never throws by contract; belt-and-braces anyway.
    jsonLog('error', 'geo_enrich_unexpected', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    running = false;
  }
}

const timer = setInterval(() => {
  tick().catch(() => {});
}, INTERVAL_MS);

jsonLog('info', 'geo_enrich_started', {
  intervalMs: INTERVAL_MS,
  db: (DATABASE_URL as string).replace(/:[^:@]+@/, ':***@'),
});

tick().catch(() => {}); // first cycle immediately

// ── Graceful shutdown ─────────────────────────────────────────────────────────
const shutdown = (signal: string): void => {
  jsonLog('info', 'geo_enrich_shutdown', { signal });
  clearInterval(timer);
  pool.end().then(() => process.exit(0)).catch(() => process.exit(1));
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
