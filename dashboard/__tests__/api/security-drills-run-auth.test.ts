/**
 * POST /api/v1/security-drills/[id]/run — permission gate (#815).
 *
 * Previously checked auth.valid only: any authenticated caller (including a
 * node-scoped key with only heartbeat/metrics permissions) could execute a
 * security-response drill. Now requires 'admin', matching the other
 * privileged operator actions.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery, mockPgPool } from '@/lib/test-utils';

vi.mock('@/lib/security-drills', () => ({
  SECURITY_DRILL_COLUMNS: 'id, status',
  runSecurityDrill: vi.fn().mockResolvedValue({ ok: true, status: 'passed' }),
}));

import { POST } from '@/app/api/v1/security-drills/[id]/run/route';
import { createAuthenticatedRequest } from '@/lib/test-utils';

function ctx(id = '1') {
  return { params: Promise.resolve({ id }) };
}

describe('POST /api/v1/security-drills/[id]/run — requires admin permission (#815)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [{ id: 1, status: 'passed' }], rowCount: 1 });
  });

  it('rejects a valid but non-admin API key', async () => {
    // authenticateRequest resolves a non-master token via pool.query
    // (lib/auth.ts uses getPool() directly, not the lib/db `query` helper).
    mockPgPool.query
      .mockResolvedValueOnce({
        rows: [{ node_id: 'node-x', permissions: ['heartbeat', 'metrics'] }],
      })
      .mockResolvedValueOnce({ rows: [] });

    const req = createAuthenticatedRequest(
      'POST',
      'http://localhost/api/v1/security-drills/1/run',
      { apiKey: 'node_scoped_heartbeat_key' }
    );
    const res = await POST(req, ctx());
    expect(res.status).toBe(403);
  });

  it('still allows a master API key to run a drill (no regression)', async () => {
    const req = createAuthenticatedRequest(
      'POST',
      'http://localhost/api/v1/security-drills/1/run'
    );
    const res = await POST(req, ctx());
    expect(res.status).toBe(200);
  });
});
