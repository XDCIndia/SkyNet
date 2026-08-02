/**
 * Regression tests for #981 — GET /api/v2/audit's `limit`/`offset` query
 * params were passed straight to `Number(...)` with no bounds and no NaN
 * check before being bound as SQL `LIMIT $n OFFSET $n` parameters in
 * services/audit-log.ts's getAuditLog(). A non-numeric value (e.g.
 * `?limit=abc`) reaches the query as NaN, which fails Postgres's parameter
 * cast and crashes the handler with an uncaught 500 instead of a clean 400;
 * a huge numeric value (e.g. `?limit=999999999`) had no upper bound at all.
 *
 * These tests exercise the real route handler end-to-end (mocked DB layer)
 * and assert malformed/unbounded limit or offset is rejected with 400
 * *before* getAuditLog() (and therefore the query) ever runs.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v2/audit/route';
import { createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v2/audit — limit/offset validation (#981)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('rejects a non-numeric limit with 400 instead of reaching the query', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?limit=not-a-number');
    const res = await GET(req);

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe('Invalid query parameters');

    // The defining assertion: the malformed value must never reach the
    // audit_log query. Before the fix, Number('not-a-number') === NaN was
    // bound directly as the LIMIT parameter.
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a non-numeric offset with 400 instead of reaching the query', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?offset=abc');
    const res = await GET(req);

    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a negative offset with 400', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?offset=-5');
    const res = await GET(req);

    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects an unbounded limit with 400 (no upper bound previously enforced)', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?limit=999999999');
    const res = await GET(req);

    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects limit=0 with 400', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?limit=0');
    const res = await GET(req);

    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('still accepts a valid limit/offset and passes them through unchanged', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit?limit=25&offset=10');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const dataCall = mockQuery.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.audit_log')
    ) as [string, unknown[]] | undefined;
    expect(dataCall).toBeDefined();
    const [, params] = dataCall!;
    expect(params).toContain(25);
    expect(params).toContain(10);
  });

  it('defaults to limit=50/offset=0 when neither is supplied', async () => {
    const req = createAuthenticatedRequest('GET', '/api/v2/audit');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const dataCall = mockQuery.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.audit_log')
    ) as [string, unknown[]] | undefined;
    expect(dataCall).toBeDefined();
    const [, params] = dataCall!;
    expect(params).toContain(50);
    expect(params).toContain(0);
  });
});
