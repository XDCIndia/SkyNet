import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';

// #1047: dashboard/middleware.ts's checkAdminAuth() used a plain `===` to
// compare the caller-supplied X-Admin-Secret header against ADMIN_SECRET —
// a non-constant-time comparison that leaks the secret via response timing.
//
// ADMIN_SECRET is captured at module load time (`const ADMIN_SECRET =
// process.env.ADMIN_SECRET`), so each test that needs a different value
// resets the module registry and re-imports after setting the env var.
async function loadMiddleware(adminSecret: string | undefined) {
  vi.resetModules();
  if (adminSecret === undefined) {
    delete (process.env as Record<string, string | undefined>).ADMIN_SECRET;
  } else {
    process.env.ADMIN_SECRET = adminSecret;
  }
  return import('@/middleware');
}

function adminReq(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost/api/v1/admin/whatever', {
    method: 'GET',
    headers,
  });
}

const ORIGINAL_ADMIN_SECRET = process.env.ADMIN_SECRET;

afterEach(() => {
  if (ORIGINAL_ADMIN_SECRET === undefined) {
    delete (process.env as Record<string, string | undefined>).ADMIN_SECRET;
  } else {
    process.env.ADMIN_SECRET = ORIGINAL_ADMIN_SECRET;
  }
});

describe('checkAdminAuth — constant-time comparison (#1047)', () => {
  it('accepts a matching X-Admin-Secret header', async () => {
    const { checkAdminAuth } = await loadMiddleware('super-secret-value');
    expect(await checkAdminAuth(adminReq({ 'X-Admin-Secret': 'super-secret-value' }))).toBe(true);
  });

  it('rejects a mismatched header of the same length', async () => {
    const { checkAdminAuth } = await loadMiddleware('super-secret-value');
    expect(await checkAdminAuth(adminReq({ 'X-Admin-Secret': 'super-secret-VALUE' }))).toBe(false);
  });

  it('rejects a shorter header without throwing (the naive timingSafeEqual-swap trap, #1047)', async () => {
    // A naive fix (`crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))`
    // with no length-normalization) throws RangeError on mismatched-length
    // buffers. The correct fix (hash both sides to a fixed digest first,
    // matching lib/auth.ts's timingSafeStringEqual, #1052/#1065) must
    // neither throw nor accidentally match.
    const { checkAdminAuth } = await loadMiddleware('super-secret-value');
    await expect(
      checkAdminAuth(adminReq({ 'X-Admin-Secret': 'short' }))
    ).resolves.toBe(false);
  });

  it('rejects a much longer header without throwing', async () => {
    const { checkAdminAuth } = await loadMiddleware('short-secret');
    await expect(
      checkAdminAuth(adminReq({ 'X-Admin-Secret': 'short-secret-but-way-way-way-longer-than-expected' }))
    ).resolves.toBe(false);
  });

  it('rejects when no X-Admin-Secret header is sent', async () => {
    const { checkAdminAuth } = await loadMiddleware('super-secret-value');
    expect(await checkAdminAuth(adminReq())).toBe(false);
  });

  it('rejects every request when ADMIN_SECRET is not configured, even an empty header', async () => {
    const { checkAdminAuth } = await loadMiddleware(undefined);
    expect(await checkAdminAuth(adminReq({ 'X-Admin-Secret': '' }))).toBe(false);
    expect(await checkAdminAuth(adminReq({ 'X-Admin-Secret': 'anything' }))).toBe(false);
  });
});

describe('timingSafeSecretEqual (#1047)', () => {
  it('returns true only for identical strings', async () => {
    const { timingSafeSecretEqual } = await loadMiddleware(undefined);
    expect(await timingSafeSecretEqual('abc123', 'abc123')).toBe(true);
    expect(await timingSafeSecretEqual('abc123', 'abc124')).toBe(false);
  });

  it('handles inputs of different lengths without throwing', async () => {
    const { timingSafeSecretEqual } = await loadMiddleware(undefined);
    await expect(timingSafeSecretEqual('a', 'a much longer string entirely')).resolves.toBe(false);
    await expect(timingSafeSecretEqual('', 'nonempty')).resolves.toBe(false);
    await expect(timingSafeSecretEqual('', '')).resolves.toBe(true);
  });
});

// Regression guard: fails against the pre-#1047 source (`adminSecret ===
// ADMIN_SECRET`) and passes once the comparison goes through a fixed-width
// digest first. A pure behavioral test can't reliably prove a *timing*
// side-channel is gone (that requires statistical timing measurement, which
// is flaky in CI) — this pins the actual code shape instead, the same way
// __tests__/lib/redis-server-only.test.ts (#347) pins an import-boundary
// invariant by reading the source.
describe('middleware.ts source — no direct secret comparison (#1047 regression guard)', () => {
  it('does not compare the admin secret with a plain equality operator', () => {
    const source = readFileSync(path.resolve(__dirname, '../middleware.ts'), 'utf8');
    expect(source).not.toMatch(/adminSecret\s*===\s*ADMIN_SECRET/);
    expect(source).not.toMatch(/ADMIN_SECRET\s*===\s*adminSecret/);
  });

  it('routes the comparison through a fixed-width digest before comparing', () => {
    const source = readFileSync(path.resolve(__dirname, '../middleware.ts'), 'utf8');
    expect(source).toMatch(/checkAdminAuth[\s\S]*timingSafeSecretEqual/);
    expect(source).toMatch(/crypto\.subtle\.digest\(['"]SHA-256['"]/);
  });
});
