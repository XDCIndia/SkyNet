/**
 * PM2 ecosystem for XDC SkyNet.
 *
 * Five long-running processes:
 *   - skynet-dashboard : Next.js server (port from PORT, default 3005)
 *   - skynet-ws       : WebSocket server (port from WS_PORT, default 3006)
 *   - skynet-ethstats : Ethstats ingestion server (port from ETHSTATS_PORT, default 3007)
 *   - skynet-geo-enrich : Node IP geolocation worker (interval GEO_ENRICH_INTERVAL_MS, default 15 min)
 *   - skynet-p2p-crawler : discv4 P2P census worker (interval P2P_CRAWL_INTERVAL_MS, default 5 min)
 *
 * Secrets are NEVER hardcoded here. PM2 inherits the shell's env, so set
 * variables in `dashboard/.env.local` (gitignored) and run:
 *
 *   set -a; source .env.local; set +a; npx pm2 start ecosystem.config.js
 *
 * Or use pm2's --env-file flag when available, or your process supervisor's
 * standard secret-injection mechanism (Kubernetes Secret, systemd
 * EnvironmentFile, etc.) in real deployments.
 *
 * Run from the dashboard/ directory.
 */

const path = require('path');
const cwd = __dirname;

const baseEnv = {
  NODE_ENV: process.env.NODE_ENV || 'production',
  PORT: process.env.PORT || '3005',
  WS_PORT: process.env.WS_PORT || '3006',
};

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
      env: baseEnv,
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
    {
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
        P2P_CRAWL_INTERVAL_MS: process.env.P2P_CRAWL_INTERVAL_MS || '300000',
        P2P_CRAWL_MAX_CANDIDATES: process.env.P2P_CRAWL_MAX_CANDIDATES || '250',
        P2P_CRAWL_SEND_INTERVAL_MS: process.env.P2P_CRAWL_SEND_INTERVAL_MS || '50',
        P2P_CRAWL_PONG_WAIT_MS: process.env.P2P_CRAWL_PONG_WAIT_MS || '5000',
      },
      out_file: path.join(cwd, 'logs', 'p2p-crawler.out.log'),
      error_file: path.join(cwd, 'logs', 'p2p-crawler.err.log'),
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: true,
    },
  ],
};
