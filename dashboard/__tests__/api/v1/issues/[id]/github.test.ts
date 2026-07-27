/**
 * Integration tests for POST /api/v1/issues/[id]/github (#102 deliverable 3).
 *
 * Creates a GitHub issue for an existing incident that doesn't already have
 * one — fixing the silent-no-op defect #231 was filed for (the Issues page
 * previously only rendered a link when github_issue_url already existed).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/issues/[id]/github/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const childProc = vi.hoisted(() => ({
  spawnSync: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: childProc.spawnSync,
  };
});

function createContext(id: string) {
  return { params: Promise.resolve({ id }) } as { params: Promise<{ id: string }> };
}

const baseIssueRow = {
  id: '5',
  node_id: '550e8400-e29b-41d4-a716-446655440000',
  node_name: 'xdc-validator-1',
  type: 'sync_stall',
  severity: 'critical',
  title: 'Node stuck at block 12345',
  description: 'No new blocks for 20 minutes',
  diagnostics: { peerCount: 1, blockHeight: 12345 },
  status: 'open',
  github_issue_url: null,
  solution_code: null,
  solution_description: null,
  occurrence_count: 3,
  first_seen: new Date().toISOString(),
  last_seen: new Date().toISOString(),
  ipv4: '203.0.113.10',
  client_type: 'geth',
  client_version: 'v2.1.0',
};

describe('POST /api/v1/issues/[id]/github', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', '/api/v1/issues/5/github');
    const res = await POST(req, createContext('5'));
    expect(res.status).toBe(401);
    expect(childProc.spawnSync).not.toHaveBeenCalled();
  });

  it('returns 400 for a non-numeric issue ID', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/abc/github');
    const res = await POST(req, createContext('abc'));
    expect(res.status).toBe(400);
    expect(childProc.spawnSync).not.toHaveBeenCalled();
  });

  it('returns 404 when the issue does not exist', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/999/github');
    const res = await POST(req, createContext('999'));
    expect(res.status).toBe(404);
    expect(childProc.spawnSync).not.toHaveBeenCalled();
  });

  it('returns 409 with the existing URL when a GitHub issue already exists', async () => {
    mockQuery.mockResolvedValueOnce([
      { ...baseIssueRow, github_issue_url: 'https://github.com/AnilChinchawale/XDCNetOwn/issues/9' },
    ]);
    const req = createAuthenticatedRequest('POST', '/api/v1/issues/5/github');
    const res = await POST(req, createContext('5'));
    expect(res.status).toBe(409);

    const body = await res.json();
    expect(body.data.alreadyExists).toBe(true);
    expect(body.data.githubIssueUrl).toBe('https://github.com/AnilChinchawale/XDCNetOwn/issues/9');
    expect(childProc.spawnSync).not.toHaveBeenCalled();
  });

  it('creates a GitHub issue via argv (no shell) and persists the URL', async () => {
    mockQuery.mockResolvedValueOnce([{ ...baseIssueRow }]);
    childProc.spawnSync.mockReturnValueOnce({
      status: 0,
      stdout: 'https://github.com/AnilChinchawale/XDCNetOwn/issues/42\n',
      stderr: '',
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/5/github');
    const res = await POST(req, createContext('5'));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.githubIssueUrl).toBe('https://github.com/AnilChinchawale/XDCNetOwn/issues/42');
    expect(body.data.alreadyExists).toBe(false);

    // argv-based invocation — no shell string interpolation (OPEA-344 pattern).
    const [bin, argv] = childProc.spawnSync.mock.calls[0] as any[];
    expect(bin).toBe('gh');
    expect(argv).toContain('issue');
    expect(argv).toContain('create');
    expect(argv).toContain('--repo');
    expect(argv).toContain('AnilChinchawale/XDCNetOwn');

    // The DB update persists the returned URL against this issue's id.
    const updateCall = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(updateCall[0]).toContain('UPDATE skynet.issues SET github_issue_url');
    expect(updateCall[1]).toEqual(['https://github.com/AnilChinchawale/XDCNetOwn/issues/42', '5']);
  });

  it('surfaces a visible 502 error when the gh CLI fails, instead of a silent no-op (#231)', async () => {
    mockQuery.mockResolvedValueOnce([{ ...baseIssueRow }]);
    childProc.spawnSync
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'gh: not authenticated', signal: null })
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'gh: not authenticated', signal: null });

    const req = createAuthenticatedRequest('POST', '/api/v1/issues/5/github');
    const res = await POST(req, createContext('5'));
    expect(res.status).toBe(502);

    const body = await res.json();
    expect(body.error).toMatch(/failed to create github issue/i);

    // Failure must not silently mark the issue as escalated.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
