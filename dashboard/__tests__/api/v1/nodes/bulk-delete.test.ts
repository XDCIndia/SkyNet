import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/bulk-delete/route';
import { createAuthenticatedRequest, createMockRequest, mockWithTransaction } from '@/lib/test-utils';

// The fleet page (#462) consumes `summary.{total,deleted,failed}` from this
// endpoint, so pin that response shape here.
describe('POST /api/v1/nodes/bulk-delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deletes nodes and returns per-batch summary', async () => {
    const ids = [
      '550e8400-e29b-41d4-a716-446655440000',
      '550e8400-e29b-41d4-a716-446655440001',
    ];

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
          return Promise.resolve({ rows: [{ name: 'node-x' }] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ids, confirm: true },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.summary).toEqual({ total: 2, deleted: 2, failed: 0 });
    expect(data.deleted).toHaveLength(2);
    expect(data.errors).toHaveLength(0);
  });

  it('reports per-node failures in the summary', async () => {
    const ids = [
      '550e8400-e29b-41d4-a716-446655440000',
      '550e8400-e29b-41d4-a716-446655440001',
    ];

    mockWithTransaction.mockImplementation(async (fn: any) => {
      let deleteCalls = 0;
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
            deleteCalls++;
            // Second node does not exist
            return Promise.resolve({ rows: deleteCalls === 1 ? [{ name: 'node-x' }] : [] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ids, confirm: true },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.summary).toEqual({ total: 2, deleted: 1, failed: 1 });
    expect(data.errors[0].error).toBe('Node not found');
  });

  it('rejects when confirm is not true', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ['550e8400-e29b-41d4-a716-446655440000'], confirm: false },
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(400);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('rejects more than 100 node ids', async () => {
    const ids = Array.from({ length: 101 }, (_, i) =>
      `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`
    );

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ids, confirm: true },
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(400);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    const req = createMockRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ['550e8400-e29b-41d4-a716-446655440000'], confirm: true },
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(401);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });
});
