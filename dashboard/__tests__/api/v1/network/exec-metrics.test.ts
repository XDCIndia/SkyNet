import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/exec-metrics/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/exec-metrics (#1174)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('returns per-client p50/p95 and clamps hours', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ client: 'geth', samples: 9, nodes: 3, mgas_p50: 30, mgas_p95: 44, exec_ms_p50: 3, exec_ms_p95: 6 }] });
    const res = await GET(createMockRequest('GET', '/api/v1/network/exec-metrics?hours=9999'));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.hours).toBe(168);
    expect(json.data.clients[0]).toMatchObject({ client: 'geth', mgas_p95: 44 });
    expect(mockQuery.mock.calls[0]![1]).toEqual([168, null]);
  });

  it('is empty before migration 280', async () => {
    mockQuery.mockRejectedValue(new Error('relation "skynet.node_exec_metrics" does not exist'));
    const json = await (await GET(createMockRequest('GET', '/api/v1/network/exec-metrics'))).json();
    expect(json.data.clients).toEqual([]);
  });
});
