import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// Regression guard for #190: dashboard/ecosystem.config.js historically
// committed live-looking secrets (DB password, API keys, JWT secret) plus
// WS_AUTH_REQUIRED=false. The file must never hardcode secret values again —
// PM2 inherits them from the shell environment instead.

const configPath = path.resolve(__dirname, '..', 'ecosystem.config.js');
const source = fs.readFileSync(configPath, 'utf-8');

// The exact values leaked in commit 913ea21 and earlier. Even after rotation
// these must never reappear in source.
const COMPROMISED_VALUES = [
  'xdc_news_2025_secure',
  'skynet-api-key-2025-secure',
  'skynet-admin-secret-2025',
  'skynet-admin-api-key-2025',
  'skynet-dashboard-key-2025',
  'skynet-jwt-secret-2025',
];

// Sensitive variables that must only ever be read from process.env, never
// assigned a literal value in the committed config.
const SENSITIVE_VARS = [
  'DATABASE_URL',
  'API_KEYS',
  'ADMIN_SECRET',
  'ADMIN_API_KEY',
  'DASHBOARD_API_KEY',
  'JWT_SECRET',
];

describe('ecosystem.config.js — no hardcoded secrets (#190)', () => {
  it('contains none of the compromised values from commit 913ea21', () => {
    for (const value of COMPROMISED_VALUES) {
      expect(source).not.toContain(value);
    }
  });

  it('does not assign literal values to sensitive env vars', () => {
    for (const name of SENSITIVE_VARS) {
      // e.g. `API_KEYS: '...'` or `JWT_SECRET = "..."` — a literal string
      // right-hand side means a hardcoded secret.
      const literalAssignment = new RegExp(
        `${name}\\s*[:=]\\s*['"\`]`,
      );
      expect(literalAssignment.test(source)).toBe(false);
    }
  });

  it('does not disable WebSocket authentication', () => {
    expect(source).not.toMatch(/WS_AUTH_REQUIRED\s*[:=]\s*['"]?false/);
  });

  // ---------------------------------------------------------------------------
  // #828: this block previously asserted that app.env contained NO sensitive
  // KEYS at all, on the model that "PM2 inherits them from the shell".
  //
  // That model caused a production outage on 2026-07-28. `pm2 restart --update-env`
  // REPLACES a process's environment with the invoking shell's, so restarting
  // from a shell that had not sourced .env stripped DATABASE_URL from the
  // dashboard, ws and ethstats processes at once. lib/env.ts then fell back to
  // its dev default of localhost:5432 while Postgres listens on 5433, and every
  // query failed. The config now loads .env/.env.local itself precisely so the
  // shell cannot be the source of truth — which necessarily means DATABASE_URL
  // and friends DO appear in app.env.
  //
  // The property worth guarding was never "the key is absent from app.env" — it
  // is "no secret VALUE is committed to git", which the three tests above cover
  // by reading the source. Note the values were already reaching pm2's state
  // regardless: ~/.pm2/dump.pm2 contained DATABASE_URL, API_KEYS, JWT_SECRET and
  // ADMIN_SECRET before this change, from processes started with .env sourced
  // into the shell. So this is not a new disclosure; see the follow-up issue on
  // dump.pm2 file permissions.
  // ---------------------------------------------------------------------------

  /** Load the config fresh, with a controlled process.env. */
  function loadConfig(env: Record<string, string | undefined>) {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete process.env[key];
    }
    try {
      delete require.cache[require.resolve(configPath)];
      return require(configPath);
    } finally {
      process.env = saved;
    }
  }

  it('reads sensitive values from the environment, never from source literals', () => {
    const config = loadConfig({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5433/db' });
    expect(Array.isArray(config.apps)).toBe(true);
    expect(config.apps.length).toBeGreaterThan(0);

    // Every sensitive value present in app.env must have come from the
    // environment or a gitignored env file — never from the committed source.
    for (const app of config.apps) {
      const env = app.env ?? {};
      for (const name of SENSITIVE_VARS) {
        if (!(name in env)) continue;
        const value = String(env[name]);
        expect(source).not.toContain(value);
      }
    }
  });

  it('honours a process-env DATABASE_URL when no env file supplies one', () => {
    // Regression guard: baseEnv originally spread only the parsed env files, so
    // a shell- or container-provided DATABASE_URL was dropped and the guard
    // below threw even though the environment was correctly configured. That
    // breaks CI and any deployment without a .env on disk.
    const url = 'postgresql://u:p@127.0.0.1:5433/from_process_env';
    const config = loadConfig({ DATABASE_URL: url });
    for (const app of config.apps) {
      expect(app.env?.DATABASE_URL).toBe(url);
    }
  });

  it('refuses to load when DATABASE_URL cannot be resolved at all', () => {
    // The check that would have prevented the 2026-07-28 outage: emitting a
    // config with no DATABASE_URL lets every process boot against lib/env.ts's
    // localhost:5432 dev fallback instead of the real database on 5433.
    // Only meaningful when no env file supplies one, which is the case in CI.
    const hasEnvFile = ['.env', '.env.local'].some((f) =>
      fs.existsSync(path.resolve(__dirname, '..', f)),
    );
    if (hasEnvFile) return;
    expect(() => loadConfig({ DATABASE_URL: undefined })).toThrow(/DATABASE_URL is not set/);
  });
});
