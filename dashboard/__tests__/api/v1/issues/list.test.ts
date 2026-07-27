/**
 * Integration tests for GET /api/v1/issues
 *
 * Lists issues and summary counts. GET is intentionally anonymous-compatible
 * so the dashboard can render the issues page without an Authorization header.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/issues/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const baseIssue = {
  id: '1',
  node_id: '550e8400-e29b-41d4-a716-446655440000',
  node_name: 'xdc-test',
  type: 'sync_stall',
  severity: 'high',
  title: 'Sync stall',
  description: 'Node is behind',
  diagnostics: { peerCount: 2 },
  status: 'open',
  resolved_by: null,
  github_issue_url: 'https://github.com/org/repo/issues/42',
  github_pr_url: null,
  solution_code: null,
  solution_description: null,
  duplicate_of: null,
  occurrence_count: 1,
  first_seen: new Date().toISOString(),
  last_seen: new Date().toISOString(),
  resolved_at: null,
  created_at: new Date().toISOString(),
  node_ip: '203.0.113.5',
  client_type: 'geth',
  client_version: 'v2.0.0',
  node_role: 'validator',
};

function mockListResponse(issues: object[] = [baseIssue], summary: object = {}) {
  mockQuery
    .mockResolvedValueOnce(issues)
    .mockResolvedValueOnce([
      {
        open_count: '1',
        critical_count: '0',
        high_count: '1',
        resolved_count: '0',
        ignored_count: '0',
        ...summary,
      },
    ]);
}

describe('GET /api/v1/issues', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('returns a list of issues and summary counts', async () => {
    mockListResponse();
    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ id: '1', status: 'open' });
    expect(body.summary).toMatchObject({ open: 1, high: 1, resolved: 0, ignored: 0, total: 1 });
  });

  it('includes resolved_by in issue rows', async () => {
    mockListResponse([{ ...baseIssue, status: 'resolved', resolved_by: 'alice' }]);
    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data[0].resolved_by).toBe('alice');
  });

  it('filters by status=ignored', async () => {
    mockListResponse([{ ...baseIssue, status: 'ignored' }]);
    const req = createMockRequest('GET', '/api/v1/issues?status=ignored');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('i.status = $1');
    expect(params).toContain('ignored');
  });

  it('filters by status=investigating', async () => {
    mockListResponse([{ ...baseIssue, status: 'investigating' }]);
    const req = createMockRequest('GET', '/api/v1/issues?status=investigating');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('i.status = $1');
    expect(params).toContain('investigating');
  });

  it('returns 400 for an invalid status filter', async () => {
    const req = createMockRequest('GET', '/api/v1/issues?status=deleted');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('defaults to ORDER BY last_seen DESC when no sort params are given', async () => {
    mockListResponse();
    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [sql] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ORDER BY i.last_seen DESC');
  });

  it('sorts by severity ascending (most severe first) when requested', async () => {
    mockListResponse();
    const req = createMockRequest('GET', '/api/v1/issues?sortBy=severity&sortOrder=asc');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [sql] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/ORDER BY\s+CASE i\.severity/);
    expect(sql).toContain("WHEN 'critical' THEN 1");
    expect(sql).toMatch(/ASC NULLS LAST, i\.id DESC/);
  });

  it('sorts by node name descending when requested', async () => {
    mockListResponse();
    const req = createMockRequest('GET', '/api/v1/issues?sortBy=node&sortOrder=desc');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [sql] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ORDER BY i.node_name DESC');
  });

  it('returns 400 for an invalid sortBy value', async () => {
    const req = createMockRequest('GET', '/api/v1/issues?sortBy=bogus');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('returns 400 for an invalid sortOrder value', async () => {
    const req = createMockRequest('GET', '/api/v1/issues?sortOrder=sideways');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('includes resolution_note in issue rows', async () => {
    mockListResponse([{ ...baseIssue, status: 'resolved', resolution_note: 'Restarted node, resynced' }]);
    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data[0].resolution_note).toBe('Restarted node, resynced');
  });

  it('strips ops-sensitive fields for anonymous callers', async () => {
    mockListResponse();
    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data[0]).not.toHaveProperty('diagnostics');
    expect(body.data[0]).not.toHaveProperty('solution_code');
    expect(body.data[0]).not.toHaveProperty('node_ip');
    expect(body.data[0]).toHaveProperty('resolved_by');
  });

  it('returns an empty list and zero summary when no issues exist', async () => {
    mockQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          open_count: '0',
          critical_count: '0',
          high_count: '0',
          resolved_count: '0',
          ignored_count: '0',
        },
      ]);

    const req = createMockRequest('GET', '/api/v1/issues');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data).toHaveLength(0);
    expect(body.summary.total).toBe(0);
  });
});
