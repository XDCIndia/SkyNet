/**
 * Route tests for GET /api/v1/snapshots/bootstrap (#735).
 *
 * The endpoint is public for dashboard read requests (GET without an
 * Authorization header), like /api/v1/snapshots. The watchdog table read
 * goes through @/lib/db, which lib/test-utils.ts mocks globally.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/snapshots/bootstrap/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { DEFAULT_MAINNET_SNAPSHOT_URL } from '@/lib/snapshot-watchdog';

const WATCHDOG_ROW = {
  endpoint: 'mainnet',
  url: DEFAULT_MAINNET_SNAPSHOT_URL,
  reachable: true,
  last_modified_at: '2026-07-26T00:00:00.000Z',
  size_bytes: '100000000000',
  previous_size_bytes: null,
  status: 'ok',
  checked_at: '2026-07-27T00:00:00.000Z',
  last_error: null,
};

describe('/api/v1/snapshots/bootstrap (#735)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a JSON bundle for mainnet by default without auth', async () => {
    mockQuery.mockResolvedValueOnce([WATCHDOG_ROW]);

    const res = await GET(createMockRequest('GET', '/api/v1/snapshots/bootstrap'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.network).toBe('mainnet');
    expect(body.data.snapshot.url).toBe(DEFAULT_MAINNET_SNAPSHOT_URL);
    expect(body.data.snapshot.status).toBe('ok');
    expect(body.data.snapshot.sizeBytes).toBe(100000000000);
    expect(body.data.script).toContain(DEFAULT_MAINNET_SNAPSHOT_URL);
    expect(body.data.script).toContain('set -euo pipefail');
    expect(Array.isArray(body.data.steps)).toBe(true);
  });

  it('serves the shell script as a downloadable attachment with format=script', async () => {
    mockQuery.mockResolvedValueOnce([WATCHDOG_ROW]);

    const res = await GET(
      createMockRequest('GET', '/api/v1/snapshots/bootstrap?network=mainnet&format=script')
    );
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/x-sh');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="xdc-mainnet-bootstrap.sh"'
    );
    expect(text).toContain('#!/usr/bin/env bash');
    expect(text).toContain(DEFAULT_MAINNET_SNAPSHOT_URL);
  });

  it('resolves the apothem network', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const res = await GET(createMockRequest('GET', '/api/v1/snapshots/bootstrap?network=apothem'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.network).toBe('apothem');
    // No watchdog row yet — bundle still builds with unknown freshness.
    expect(body.data.snapshot.status).toBe('unknown');
    expect(body.data.snapshot.ageSeconds).toBeNull();
  });

  it('rejects an unknown network with the available list', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/snapshots/bootstrap?network=devnet'));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.availableNetworks).toEqual(['mainnet', 'apothem']);
  });

  it('rejects an invalid format', async () => {
    const res = await GET(
      createMockRequest('GET', '/api/v1/snapshots/bootstrap?format=xml')
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('still serves a bundle when watchdog storage is not initialized', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.snapshot_watchdog" does not exist'));

    const res = await GET(createMockRequest('GET', '/api/v1/snapshots/bootstrap'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.snapshot.status).toBe('unknown');
    expect(body.data.snapshot.url).toBe(DEFAULT_MAINNET_SNAPSHOT_URL);
  });
});
