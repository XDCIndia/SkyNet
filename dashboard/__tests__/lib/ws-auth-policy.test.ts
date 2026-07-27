/**
 * Unit tests for lib/ws-auth-policy.ts (#162 close-out).
 *
 * ws-server.ts self-executes main() and can never be imported directly by
 * tests (see the header comment on lib/ws-acl.ts), so the WS_AUTH_REQUIRED
 * kill-switch decision is extracted into the pure resolveWsAuthRequired
 * helper and tested here instead.
 */

import { describe, it, expect } from 'vitest';
import { resolveWsAuthRequired } from '@/lib/ws-auth-policy';

describe('resolveWsAuthRequired', () => {
  it('defaults to auth-required when WS_AUTH_REQUIRED is unset', () => {
    const result = resolveWsAuthRequired({});
    expect(result.required).toBe(true);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('defaults to auth-required in production when WS_AUTH_REQUIRED is unset', () => {
    const result = resolveWsAuthRequired({ NODE_ENV: 'production' });
    expect(result.required).toBe(true);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('honours WS_AUTH_REQUIRED=false in development', () => {
    const result = resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'false', NODE_ENV: 'development' });
    expect(result.required).toBe(false);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('honours WS_AUTH_REQUIRED=false when NODE_ENV is unset (local dev)', () => {
    const result = resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'false' });
    expect(result.required).toBe(false);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('honours WS_AUTH_REQUIRED=false in test env', () => {
    const result = resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'false', NODE_ENV: 'test' });
    expect(result.required).toBe(false);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('IGNORES WS_AUTH_REQUIRED=false in production and fails secure', () => {
    const result = resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'false', NODE_ENV: 'production' });
    expect(result.required).toBe(true);
    expect(result.ignoredInProduction).toBe(true);
  });

  it('does not flag ignoredInProduction when auth is not opted out, even in production', () => {
    const result = resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'true', NODE_ENV: 'production' });
    expect(result.required).toBe(true);
    expect(result.ignoredInProduction).toBe(false);
  });

  it('only treats the exact string "false" as an opt-out (fail secure on typos)', () => {
    expect(resolveWsAuthRequired({ WS_AUTH_REQUIRED: 'False' }).required).toBe(true);
    expect(resolveWsAuthRequired({ WS_AUTH_REQUIRED: '0' }).required).toBe(true);
    expect(resolveWsAuthRequired({ WS_AUTH_REQUIRED: '' }).required).toBe(true);
  });
});
