/**
 * PM2 ecosystem for XDC SkyNet.
 *
 * Five long-running processes:
 *   - skynet-dashboard : Next.js server (port from PORT, default 3005).
 *                        Runs NO background jobs — RUN_BACKGROUND_JOBS=false (#167).
 *   - skynet-ws       : WebSocket server (port from WS_PORT, default 3006)
 *   - skynet-ethstats : Ethstats ingestion server (port from ETHSTATS_PORT, default 3007)
 *   - skynet-worker   : the 35 scheduled background jobs — alert engine, escalation,
 *                       divergence detectors, stall predictor, RPC probes (#167)
 *   - skynet-geo-enrich : Node IP geolocation worker (interval GEO_ENRICH_INTERVAL_MS, default 15 min)
 *
 * skynet-p2p-crawler is OPT-IN (#1132): it is only added to `apps` when
 * P2P_CRAWLER_ENABLED=true (env or env files), so a plain
 * `pm2 start ecosystem.config.js` starts exactly the apps it always did. Start it explicitly:  P2P_CRAWLER_ENABLED=true npx pm2 start ecosystem.config.js --only skynet-p2p-crawler
 * It seeds from XDC_BOOTNODES / the built-in XDC list and skynet.bootnodes and writes
 * skynet.p2p_peers. Verify rows afterwards; see docs/P2P-CRAWLER.md.
 *
 * skynet-pqprobe is OPT-IN as well: only added to `apps` when PQ_PROBE_ENABLED=true. It is the rpc_tls active probe
 * (pq-probe-worker.ts). It needs Node 24 or newer (OpenSSL 3.5 can offer X25519MLKEM768); set PQ_PROBE_NODE to that binary's
 * absolute path (default: `node` on PATH, which must already be 24+). The other apps keep their own Node. Start it explicitly:
 *   PQ_PROBE_ENABLED=true PQ_PROBE_NODE=/path/to/node24 npx pm2 start ecosystem.config.js --only skynet-pqprobe
 * Targets come from XDC_QNET5051_RPC_URL plus PQ_TLS_TARGETS (chainId:label=https://host,...). See docs/PQ-RPC-TLS-PROBE.md.
 *
 * Secrets are NEVER hardcoded here. This config LOADS them from the env files
 * itself (.env, then .env.local layered on top), so every process gets the same
 * configuration regardless of which shell pm2 was invoked from.
 *
 *   npx pm2 start ecosystem.config.js
 *   npx pm2 restart ecosystem.config.js --only skynet-dashboard
 *
 * That second form is the one to use for restarts. It re-reads this file, so the
 * env files are re-applied.
 *
 * Do NOT use `pm2 restart <name> --update-env`: that flag REPLACES the process
 * environment with the invoking shell's. Running it from a shell without
 * DATABASE_URL silently stripped it from skynet-dashboard, skynet-ws AND
 * skynet-ethstats on 2026-07-28. lib/env.ts then fell back to its dev default
 * of postgresql://localhost:5432/skynet while Postgres listens on 5433, so
 * every query got ECONNREFUSED, the 'database' circuit breaker latched OPEN,
 * and the failure looked different in each process: the dashboard 500'd every
 * route, ws broadcast EMPTY node frames that silently overwrote good
 * server-rendered data, and ethstats logged 42,316 db errors. Loading the env
 * files here removes the shell from the equation. See #828.
 *
 * Precedence, highest first: real process env (explicit overrides, CI) →
 * .env.local → .env → the defaults below.
 *
 * Run from the dashboard/ directory.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const cwd = __dirname;

/**
 * Parse .env then .env.local WITHOUT mutating process.env, so precedence stays
 * explicit and this file has no side effects when required by tooling.
 */
function loadEnvFiles() {
  const merged = {};
  for (const file of ['.env', '.env.local']) {
    const full = path.join(cwd, file);
    if (!fs.existsSync(full)) continue;
    try {
      Object.assign(merged, dotenv.parse(fs.readFileSync(full)));
    } catch (err) {
      // A malformed env file must not silently yield a half-configured fleet.
      throw new Error(`Failed to parse ${file}: ${err.message}`);
    }
  }
  return merged;
}

const fileEnv = loadEnvFiles();

/** Real process env wins over the files; the files win over the defaults. */
const pick = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;

/**
 * Keys that must resolve from the real process env even when the env files do
 * not mention them at all — a container or CI runner supplies configuration
 * that way, with no .env on disk. Without this, spreading only `fileEnv` meant
 * a shell-provided DATABASE_URL was silently dropped and the guard below threw
 * even though the environment was correctly configured.
 */
const ALWAYS_FROM_ENV = [
  'DATABASE_URL',
  'NODE_ENV',
  'PORT',
  'WS_PORT',
  'ETHSTATS_PORT',
];

const baseEnv = { ...fileEnv };

// Overlay the real process env so it takes precedence — but only for keys the
// files already define plus ALWAYS_FROM_ENV, rather than every variable in the
// invoking shell. Copying the whole shell in would bake PATH, HOME, SSH_* and
// similar into the pm2 app definition (and therefore into ~/.pm2/dump.pm2),
// which is both noise and a wider disclosure surface than this needs.
for (const key of new Set([...Object.keys(fileEnv), ...ALWAYS_FROM_ENV])) {
  if (process.env[key] !== undefined) baseEnv[key] = process.env[key];
}

baseEnv.NODE_ENV = pick('NODE_ENV', 'production');
baseEnv.PORT = pick('PORT', '3005');
baseEnv.WS_PORT = pick('WS_PORT', '3006');

// Fail loudly at config-load time rather than letting a process boot against
// the wrong database. This is the specific check that would have prevented the
// 2026-07-28 outage.
if (!baseEnv.DATABASE_URL) {
  throw new Error(
    'DATABASE_URL is not set and was not found in dashboard/.env or .env.local. ' +
    'Refusing to generate a pm2 config that would boot against lib/env.ts\'s ' +
    'dev fallback (localhost:5432) instead of the real database.'
  );
}

// Opt-in apps (#1132): present in `apps` only when explicitly requested, so a
// plain `pm2 start ecosystem.config.js` starts exactly the same set as before.
const optInApps = [];
if (pick('P2P_CRAWLER_ENABLED', 'false') === 'true') {
  optInApps.push({
    name: 'skynet-p2p-crawler',
    script: 'node_modules/.bin/tsx',
    args: ['p2p-crawler-worker.ts'],
    cwd,
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_restarts: 10,
    min_uptime: '30s',
    max_memory_restart: '256M',
    kill_timeout: 5000,
    env: {
      ...baseEnv,
      P2P_CRAWL_INTERVAL_MS: pick('P2P_CRAWL_INTERVAL_MS', '300000'),
    },
    out_file: path.join(cwd, 'logs', 'p2p-crawler.out.log'),
    error_file: path.join(cwd, 'logs', 'p2p-crawler.err.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
  });
}

if (pick('PQ_PROBE_ENABLED', 'false') === 'true') {
  optInApps.push({
    name: 'skynet-pqprobe',
    // Runs under its own Node (>= 24): tsx is launched by that binary, so the probe's OpenSSL is 3.5. The other apps are untouched.
    script: 'node_modules/tsx/dist/cli.mjs',
    interpreter: pick('PQ_PROBE_NODE', 'node'),
    args: ['pq-probe-worker.ts'],
    cwd,
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_restarts: 10,
    min_uptime: '30s',
    max_memory_restart: '256M',
    kill_timeout: 5000,
    env: {
      ...baseEnv,
      PQ_PROBE_INTERVAL_MS: pick('PQ_PROBE_INTERVAL_MS', '300000'),
      PQ_PROBE_REGION: pick('PQ_PROBE_REGION', 'default'),
      PQ_TLS_TARGETS: pick('PQ_TLS_TARGETS', ''),
    },
    out_file: path.join(cwd, 'logs', 'pqprobe.out.log'),
    error_file: path.join(cwd, 'logs', 'pqprobe.err.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true,
  });
}

module.exports = {
  apps: [
    {
      name: 'skynet-dashboard',
      script: 'node_modules/next/dist/bin/next',
      args: ['start', '-p', baseEnv.PORT],
      cwd,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '30s',
      max_memory_restart: '1G',
      kill_timeout: 10000,
      listen_timeout: 30000,
      // #167: the 35 scheduled jobs (alert engine, escalation, divergence
      // detectors, stall predictor, RPC probes, ...) now run in skynet-worker
      // below, NOT here. lib/server-init.ts's shouldRunBackgroundJobsInProcess()
      // reads this flag, so the web process skips its in-process copy and the
      // two cannot double-fire. Without it, both processes would run the alert
      // engine and duplicate every notification.
      env: { ...baseEnv, RUN_BACKGROUND_JOBS: 'false' },
      out_file: path.join(cwd, 'logs', 'dashboard.out.log'),
      error_file: path.join(cwd, 'logs', 'dashboard.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    {
      name: 'skynet-ws',
      script: 'node_modules/.bin/tsx',
      args: ['ws-server.ts'],
      cwd,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '30s',
      max_memory_restart: '512M',
      kill_timeout: 5000,
      env: baseEnv,
      out_file: path.join(cwd, 'logs', 'ws.out.log'),
      error_file: path.join(cwd, 'logs', 'ws.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    {
      name: 'skynet-ethstats',
      script: 'node_modules/.bin/tsx',
      args: ['ethstats-server.ts'],
      cwd,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '30s',
      max_memory_restart: '512M',
      kill_timeout: 5000,
      env: {
        ...baseEnv,
        ETHSTATS_PORT: process.env.ETHSTATS_PORT || '3007',
      },
      out_file: path.join(cwd, 'logs', 'ethstats.out.log'),
      error_file: path.join(cwd, 'logs', 'ethstats.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    {
      // #167: the 35 scheduled jobs, moved out of the Next.js web process.
      // worker.ts and lib/server-init.ts's RUN_BACKGROUND_JOBS guard both
      // already existed but were never wired to pm2 — the worker had never
      // run. Verified before wiring: it boots under tsx and starts all 35 jobs
      // with 0 errors (tested against a schema clone, not production, so the
      // boot test could not double-fire the alert engine).
      //
      // Why a separate process rather than in-process (see #828): a crash or
      // OOM in either no longer takes the other down. Kill the dashboard and
      // alerting keeps working; kill the worker and the site stays up with
      // stale background data. During the metrics double-registration outage
      // today, ethstats kept ingesting precisely because it was separate.
      name: 'skynet-worker',
      script: 'node_modules/.bin/tsx',
      args: ['worker.ts'],
      cwd,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '30s',
      max_memory_restart: '512M',
      kill_timeout: 10000,
      env: {
        ...baseEnv,
        // Must NOT inherit the dashboard's 'false' — this is the process that
        // is supposed to run them.
        RUN_BACKGROUND_JOBS: 'true',
        WORKER_METRICS_PORT: process.env.WORKER_METRICS_PORT || '9108',
      },
      out_file: path.join(cwd, 'logs', 'worker.out.log'),
      error_file: path.join(cwd, 'logs', 'worker.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    {
      name: 'skynet-geo-enrich',
      script: 'node_modules/.bin/tsx',
      args: ['geo-enrich-worker.ts'],
      cwd,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '30s',
      max_memory_restart: '256M',
      kill_timeout: 5000,
      env: {
        ...baseEnv,
        GEO_ENRICH_INTERVAL_MS: process.env.GEO_ENRICH_INTERVAL_MS || '900000',
      },
      out_file: path.join(cwd, 'logs', 'geo-enrich.out.log'),
      error_file: path.join(cwd, 'logs', 'geo-enrich.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
    ...optInApps,
  ],
};
