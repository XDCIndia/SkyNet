// SkyNet API Monitor PM2 Configuration
// Usage: pm2 start skynet-monitor.config.js

const path = require('path');

module.exports = {
  apps: [{
    name: 'skynet-monitor',
    // #988: was hardcoded to the old repo name/path
    // (/root/.openclaw/workspace/XDCNetOwn/...), which does not exist on the
    // deployed host — the repo root there is WORKSPACE_DIR, default
    // /root/workspace/SkyNet (see scripts/deploy.sh). Resolved relative to
    // this file so it stays correct regardless of where the repo is checked
    // out.
    script: path.join(__dirname, 'skynet-monitor.js'),
    instances: 1,
    autorestart: true,
    watch: false,
    max_memory_restart: '100M',
    env: {
      NODE_ENV: 'production',
      SKYNET_API_URL: 'http://localhost:3005/api/v1/nodes?limit=1',
      // #988: production's pm2 app is 'skynet-dashboard' (see
      // dashboard/ecosystem.config.js) — 'xdcnetown' is the old app name.
      SKYNET_PM2_APP: 'skynet-dashboard',
      SKYNET_MONITOR_LOG: '/var/log/skynet-monitor.log'
    },
    log_file: '/var/log/skynet-monitor-pm2.log',
    out_file: '/var/log/skynet-monitor-out.log',
    error_file: '/var/log/skynet-monitor-error.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    merge_logs: true
  }]
};