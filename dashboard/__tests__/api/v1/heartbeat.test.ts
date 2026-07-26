/**
 * Route tests for issue #694 — /api/v1/heartbeat push + management endpoints.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listGET, POST as createPOST } from '@/app/api/v1/heartbeat/route';
import { GET as pingGET, POST as pingPOST } from '@/app/api/v1/heartbeat/[token]/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';
import { generateToken } from '@/lib/heartbeat-monitors';

const MASTER_KEY = 'test_master_key_12345';

function tokenParams(token: string) {
  return { params: Promise.resolve({ token }) };
}

describe('push endpoint /api/v1/heartbeat/[token] (#694)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('records a ping for a valid token (POST)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 3, name: 'backup' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // resolve alert

    const token = generateToken();
    const req = createMockRequest('POST', `http://localhost/api/v1/heartbeat/${token}`);
    const res = await pingPOST(req, tokenParams(token));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.name).toBe('backup');
  });

  it('records a ping via GET as well (curl-friendly)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 3, name: 'retention' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const token = generateToken();
    const req = createMockRequest('GET', `http://localhost/api/v1/heartbeat/${token}`);
    const res = await pingGET(req, tokenParams(token));
    expect(res.status).toBe(200);
  });

  it('404s on a well-formed but unknown token', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const token = generateToken();
    const req = createMockRequest('POST', `http://localhost/api/v1/heartbeat/${token}`);
    const res = await pingPOST(req, tokenParams(token));
    expect(res.status).toBe(404);
  });

  it('404s on a malformed token without touching the DB', async () => {
    const req = createMockRequest('POST', 'http://localhost/api/v1/heartbeat/not-a-token');
    const res = await pingPOST(req, tokenParams('not-a-token'));
    expect(res.status).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('never echoes whether a token exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const unknown = await (
      await pingPOST(
        createMockRequest('POST', `http://localhost/api/v1/heartbeat/${generateToken()}`),
        tokenParams(generateToken())
      )
    ).json();
    const malformed = await (
      await pingPOST(
        createMockRequest('POST', 'http://localhost/api/v1/heartbeat/zzz'),
        tokenParams('zzz')
      )
    ).json();
    expect(unknown.code).toBe(malformed.code);
  });
});

describe('management endpoint /api/v1/heartbeat (#694)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('GET requires authentication', async () => {
    const req = createMockRequest('GET', 'http://localhost/api/v1/heartbeat');
    const res = await listGET(req);
    expect(res.status).toBe(401);
  });

  it('GET lists monitors with computed status', async () => {
    const row = {
      id: 1,
      name: 'backup',
      description: 'nightly backup',
      expected_interval_seconds: 86400,
      grace_seconds: 3600,
      last_ping_at: new Date().toISOString(),
      enabled: true,
      created_at: new Date().toISOString(),
    };
    // checkHeartbeatMonitors: SELECT + resolve; then listMonitors: SELECT
    mockQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [row] });

    const req = createAuthenticatedRequest('GET', 'http://localhost/api/v1/heartbeat', {
      apiKey: MASTER_KEY,
    });
    const res = await listGET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.monitors).toHaveLength(1);
    expect(body.data.monitors[0].status).toBe('ok');
    expect(body.data.alerting).toEqual([]);
  });

  it('POST creates a monitor and returns the token once', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 5,
          name: 'backup',
          description: null,
          expected_interval_seconds: 86400,
          grace_seconds: 3600,
          last_ping_at: null,
          enabled: true,
          created_at: new Date().toISOString(),
        },
      ],
      rowCount: 1,
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/heartbeat', {
      apiKey: MASTER_KEY,
      body: { name: 'backup', expectedIntervalSeconds: 86400, graceSeconds: 3600 },
    });
    const res = await createPOST(req);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.token).toMatch(/^[a-f0-9]{64}$/);
    expect(body.data.pingUrl).toBe(`/api/v1/heartbeat/${body.data.token}`);
    expect(body.data.monitor.name).toBe('backup');
    // The hash — not the token — is what gets stored.
    const [, insertParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(insertParams).not.toContain(body.data.token);
  });

  it('POST rejects invalid input', async () => {
    const cases: Record<string, unknown>[] = [
      {}, // missing name + interval
      { name: 'x', expectedIntervalSeconds: 10 }, // interval below minimum
      { name: 'x', expectedIntervalSeconds: 86400, graceSeconds: -1 },
      { name: 'x', expectedIntervalSeconds: 'soon' },
    ];
    for (const body of cases) {
      const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/heartbeat', {
        apiKey: MASTER_KEY,
        body,
      });
      const res = await createPOST(req);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('POST maps a duplicate name to 409', async () => {
    const err = new Error('duplicate key') as Error & { code?: string };
    err.code = '23505';
    mockQuery.mockRejectedValueOnce(err);

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/heartbeat', {
      apiKey: MASTER_KEY,
      body: { name: 'backup', expectedIntervalSeconds: 86400 },
    });
    const res = await createPOST(req);
    expect(res.status).toBe(409);
  });
});
