/**
 * POST /api/v1/relayer-workflows/[id]/trigger — permission gate (#815).
 *
 * Previously checked auth.valid only: any authenticated caller (including a
 * node-scoped key with only heartbeat/metrics permissions) could force a
 * live relayer dispatch. Now requires 'admin', matching the other
 * privileged operator actions.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery, mockPgPool } from '@/lib/test-utils';

vi.mock('@/lib/relayer-workflows', () => ({
  executeRelayerWorkflow: vi.fn().mockResolvedValue({ ok: true, status: 'succeeded', executionId: 1 }),
}));

import { POST } from '@/app/api/v1/relayer-workflows/[id]/trigger/route';
import { createAuthenticatedRequest } from '@/lib/test-utils';

function ctx(id = '1') {
  return { params: Promise.resolve({ id }) };
}

describe('POST /api/v1/relayer-workflows/[id]/trigger — requires admin permission (#815)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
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
      'http://localhost/api/v1/relayer-workflows/1/trigger',
      { apiKey: 'node_scoped_heartbeat_key' }
    );
    const res = await POST(req, ctx());
    expect(res.status).toBe(403);
  });

  it('still allows a master API key to trigger a workflow (no regression)', async () => {
    const req = createAuthenticatedRequest(
      'POST',
      'http://localhost/api/v1/relayer-workflows/1/trigger'
    );
    const res = await POST(req, ctx());
    expect(res.status).toBe(200);
  });
});
