// PM2 ecosystem config. All secrets are read from the environment at startup;
// nothing sensitive should live in this file.
//
// Required env: DATABASE_URL, API_KEYS, ADMIN_SECRET, ADMIN_API_KEY,
//               DASHBOARD_API_KEY, JWT_SECRET.
// Optional env: PORT (default 3005), WS_PORT (default 3006),
//               WS_AUTH_REQUIRED (default false), NODE_ENV (default production).

const sharedEnv = {
  NODE_ENV: process.env.NODE_ENV || 'production',
  DATABASE_URL: process.env.DATABASE_URL,
  API_KEYS: process.env.API_KEYS,
  JWT_SECRET: process.env.JWT_SECRET,
  PORT: process.env.PORT || 3005,
  WS_PORT: process.env.WS_PORT || 3006,
};

module.exports = {
  apps: [
    {
      name: 'skynet-dashboard',
      script: 'node_modules/next/dist/bin/next',
      args: `start -p ${sharedEnv.PORT}`,
      cwd: process.env.SKYNET_CWD || process.cwd(),
      env: {
        ...sharedEnv,
        ADMIN_SECRET: process.env.ADMIN_SECRET,
        ADMIN_API_KEY: process.env.ADMIN_API_KEY,
        DASHBOARD_API_KEY: process.env.DASHBOARD_API_KEY,
      },
    },
    {
      name: 'skynet-ws',
      script: 'node_modules/.bin/tsx',
      args: 'ws-server.ts',
      cwd: process.env.SKYNET_CWD || process.cwd(),
      env: {
        ...sharedEnv,
        WS_AUTH_REQUIRED: process.env.WS_AUTH_REQUIRED || 'false',
      },
    },
  ],
};
