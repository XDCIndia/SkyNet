// Standalone PQ probe worker for XDC SkyNet: the rpc_tls active probe.
// Run with Node 24 or newer (OpenSSL 3.5 can offer X25519MLKEM768):  node_modules/.bin/tsx pq-probe-worker.ts
// Opt-in PM2 app `skynet-pqprobe` (ecosystem.config.js), off unless PQ_PROBE_ENABLED=true.
//
// Every PQ_PROBE_INTERVAL_MS (default 5 min): run the runtime self-test, probe each configured target (lib/pq-probe/targets.ts),
// classify, and insert one row per target into skynet.pq_probe_results. The web process never opens TLS probes: pq-status
// only reads the latest rows. A cycle that throws never kills the process.

import { Pool } from 'pg';
import { classifyTlsProbe } from './lib/pq-probe/classify';
import { runSelfTest } from './lib/pq-probe/self-test';
import { runTlsProbe } from './lib/pq-probe/tls';
import { probeTargets } from './lib/pq-probe/targets';
import { insertProbe, pruneProbes } from './lib/pq-layer-store';

const DATABASE_URL = process.env.DATABASE_URL;
const INTERVAL_MS = Math.max(30_000, parseInt(process.env.PQ_PROBE_INTERVAL_MS || '300000'));
const TIMEOUT_MS = parseInt(process.env.PQ_PROBE_TIMEOUT_MS || '10000');
const REGION = (process.env.PQ_PROBE_REGION || 'default').slice(0, 64);

type Level = 'info' | 'warn' | 'error';
const log = (level: Level, message: string, context?: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ timestamp: new Date().toISOString(), level, service: 'skynet-pqprobe', message, ...context }) + '\n');
};

if (!DATABASE_URL) {
  log('error', 'DATABASE_URL environment variable is required');
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL as string, max: 2, idleTimeoutMillis: 30_000 });
pool.on('error', (err) => log('error', 'pq_probe_pool_error', { error: err.message }));

let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { targets, skipped } = probeTargets();
    if (skipped) log('warn', 'pq_probe_targets_skipped', { skipped });
    if (!targets.length) { log('warn', 'pq_probe_no_targets'); return; }
    const selfTest = await runSelfTest();
    if (!selfTest.ok) log('warn', 'pq_probe_self_test_failed', { reason: selfTest.reason, node: selfTest.nodeVersion });
    for (const t of targets) {
      const probedAt = new Date();
      try {
        const result = classifyTlsProbe(await runTlsProbe(t.url, selfTest, { timeoutMs: TIMEOUT_MS }));
        await insertProbe(pool, { chainId: t.chainId, layer: 'rpc_tls', region: REGION, targetLabel: t.label, probedAt, ok: result.status !== 'Unknown', result });
        log('info', 'pq_probe_result', { chainId: t.chainId, target: t.label, status: result.status, group: result.group, reason: result.reason });
      } catch (err) {
        log('error', 'pq_probe_target_failed', { chainId: t.chainId, target: t.label, error: err instanceof Error ? err.name : 'error' });
      }
    }
    const pruned = await pruneProbes(pool).catch(() => -1);
    if (pruned > 0) log('info', 'pq_probe_pruned', { rows: pruned });
  } catch (err) {
    log('error', 'pq_probe_unexpected', { error: err instanceof Error ? err.name : 'error' });
  } finally {
    running = false;
  }
}

const timer = setInterval(() => { tick().catch(() => {}); }, INTERVAL_MS);
log('info', 'pq_probe_started', { intervalMs: INTERVAL_MS, region: REGION, node: process.version });
tick().catch(() => {});

const shutdown = (signal: string): void => {
  log('info', 'pq_probe_shutdown', { signal });
  clearInterval(timer);
  pool.end().then(() => process.exit(0)).catch(() => process.exit(1));
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
