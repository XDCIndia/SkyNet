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

  it('only passes non-secret settings through env', () => {
    const config = require(configPath);
    expect(Array.isArray(config.apps)).toBe(true);
    expect(config.apps.length).toBeGreaterThan(0);
    for (const app of config.apps) {
      const env = app.env ?? {};
      for (const key of Object.keys(env)) {
        expect(SENSITIVE_VARS).not.toContain(key);
      }
    }
  });
});
