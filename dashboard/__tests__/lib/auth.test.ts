import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  authenticateRequest,
  isDashboardReadRequest,
  hasPermission,
} from '@/lib/auth';

function req(method: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(new URL('http://localhost/api/v1/test'), {
    method,
    headers: new Headers(headers),
  });
}

const ORIGINAL_ENV = { ...process.env };

describe('authenticateRequest — auth bypass removed (#161)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('rejects requests with no Authorization header even when ENABLE_AUTH=false is set', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(req('POST'));
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/Missing Authorization header/);
  });

  it('rejects requests with a bogus token even when ENABLE_AUTH=false is set', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer bogus_token' })
    );
    expect(result.valid).toBe(false);
  });

  it('accepts valid bearer token', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'test_master_key_12345';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer test_master_key_12345' })
    );
    expect(result.valid).toBe(true);
  });

  it('fails closed in production when API_KEYS is missing', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.API_KEYS = '';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything' })
    );
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/not configured/i);
  });

  it('rejects requests missing the Authorization header in production', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(req('POST'));
    expect(result.valid).toBe(false);
  });
});

describe('isDashboardReadRequest — no longer honors ENABLE_AUTH=false (#161)', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('returns true for browser GETs without auth header (intended behavior)', () => {
    expect(isDashboardReadRequest(req('GET'))).toBe(true);
  });

  it('returns false for POSTs even when ENABLE_AUTH=false is set', () => {
    process.env.ENABLE_AUTH = 'false';
    expect(isDashboardReadRequest(req('POST'))).toBe(false);
  });

  it('returns false for GETs that carry an Authorization header', () => {
    expect(
      isDashboardReadRequest(req('GET', { authorization: 'Bearer x' }))
    ).toBe(false);
  });
});

describe('hasPermission', () => {
  it('grants any permission when caller has wildcard', () => {
    expect(hasPermission({ valid: true, permissions: ['*'] }, 'nodes:write')).toBe(true);
  });

  it('rejects when auth result is invalid', () => {
    expect(hasPermission({ valid: false }, 'nodes:read')).toBe(false);
  });

  it('grants only listed permissions', () => {
    expect(
      hasPermission({ valid: true, permissions: ['nodes:read'] }, 'nodes:read')
    ).toBe(true);
    expect(
      hasPermission({ valid: true, permissions: ['nodes:read'] }, 'nodes:write')
    ).toBe(false);
  });
});
