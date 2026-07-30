import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/bulk-delete/route';
import { createAuthenticatedRequest, createMockRequest, mockWithTransaction, mockQuery } from '@/lib/test-utils';

const TABLES_IN_ORDER = [
  'skynet.node_metrics',
  'skynet.peer_snapshots',
  'skynet.incidents',
  'skynet.issues',
  'skynet.command_queue',
  'skynet.api_keys',
];

// The fleet page (#462) consumes `summary.{total,deleted,failed}` from this
// endpoint, so pin that response shape here.
describe('POST /api/v1/nodes/bulk-delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // auditLog() writes through the standalone `query` export — let every
    // INSERT INTO skynet.audit_log resolve by default.
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('deletes nodes and returns per-batch summary', async () => {
    const ids = [
      '550e8400-e29b-41d4-a716-446655440000',
      '550e8400-e29b-41d4-a716-446655440001',
    ];

    const queries: Array<{ sql: string; params: unknown[] }> = [];
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('DELETE FROM skynet.nodes')) {
            return Promise.resolve({
              rows: ids.map((id) => ({ id, name: `node-${id.slice(-4)}` })),
            });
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

    // #807: exactly one batched statement per table (7 total for the
    // dependent tables + skynet.nodes), never one per node.
    expect(queries).toHaveLength(7);
    TABLES_IN_ORDER.forEach((table, i) => {
      expect(queries[i]!.sql).toContain(`DELETE FROM ${table}`);
      expect(queries[i]!.sql).toContain('= ANY($1::uuid[])');
      expect(queries[i]!.params).toEqual([ids]);
    });
    expect(queries[6]!.sql).toContain('DELETE FROM skynet.nodes');
    expect(queries[6]!.sql).toContain('WHERE id = ANY($1::uuid[])');
    expect(queries[6]!.params).toEqual([ids]);

    // #807: still inside the existing single transaction.
    expect(mockWithTransaction).toHaveBeenCalledTimes(1);

    // #812: node.delete is audit-logged, once per node actually deleted.
    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCalls).toHaveLength(2);
    expect(auditCalls[0]![1]).toEqual(
      expect.arrayContaining([expect.any(String), 'node.delete'])
    );
  });

  it('reports per-node failures in the summary and only audit-logs the ones that succeeded', async () => {
    const ids = [
      '550e8400-e29b-41d4-a716-446655440000',
      '550e8400-e29b-41d4-a716-446655440001',
    ];

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
            // Only the first id actually existed.
            return Promise.resolve({ rows: [{ id: ids[0], name: 'node-x' }] });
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

    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCalls).toHaveLength(1);
  });

  it('does not fail the request when the audit log write fails, but surfaces it (#812/#892)', async () => {
    const ids = ['550e8400-e29b-41d4-a716-446655440000'];

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
            return Promise.resolve({ rows: [{ id: ids[0], name: 'node-x' }] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
      return fn(mockClient);
    });

    // auditLog() catches this internally (services/audit-log.ts) and logs
    // loudly instead of throwing — the deletes already committed inside
    // withTransaction() above, so aborting here would misreport a delete
    // that already succeeded as a failure (#892). Simulate that failure mode.
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('audit_log insert failed'));
      }
      return Promise.resolve({ rows: [] }); // includes the fallback INSERT INTO skynet.alerts
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: ids, confirm: true },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.summary).toEqual({ total: 1, deleted: 1, failed: 0 });
    // #892: the deletion succeeded regardless, but the response must say the
    // audit trail is degraded rather than pretending it landed.
    expect(data.auditWarning).toMatch(/1 of 1 deletions failed to record an audit log entry/);

    // #892: failure is also raised as a critical, deduped alert.
    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
    const [, alertParams] = alertCall as [string, any[]];
    expect(alertParams[2]).toBe('audit-log-failure-node.delete');
  });

  // Post-merge fix: Postgres always returns uuid columns lowercased, but
  // BulkDeleteSchema (z.string().uuid()) accepts uppercase UUIDs, and the
  // lookup used to key/match on the caller's original casing. An uppercase
  // UUID's row was genuinely deleted but reported as 'Node not found', and
  // because `deleted` stayed empty, no audit entry was written either.
  it('deletes and audit-logs a node requested with an uppercase UUID', async () => {
    const upper = '550E8400-E29B-41D4-A716-446655440000';
    const lower = upper.toLowerCase();

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
            // Postgres returns uuid columns lowercased regardless of the
            // case supplied in the query parameter.
            return Promise.resolve({ rows: [{ id: lower, name: 'node-upper' }] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: [upper], confirm: true },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.summary).toEqual({ total: 1, deleted: 1, failed: 0 });
    expect(data.errors).toHaveLength(0);
    expect(data.deleted).toEqual([{ id: upper, name: 'node-upper' }]);

    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCalls).toHaveLength(1);
  });

  it('does not double-count a duplicate id (possibly re-cased) into deleted', async () => {
    const lower = '550e8400-e29b-41d4-a716-446655440000';
    const upper = lower.toUpperCase();

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('DELETE FROM skynet.nodes')) {
            return Promise.resolve({ rows: [{ id: lower, name: 'node-dup' }] });
          }
          return Promise.resolve({ rows: [] });
        }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/bulk-delete', {
      body: { nodeIds: [lower, upper], confirm: true },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    // Only one row was ever deleted — the duplicate request entry must not
    // inflate `deleted` to 2.
    expect(data.summary).toEqual({ total: 2, deleted: 1, failed: 0 });
    expect(data.deleted).toHaveLength(1);

    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCalls).toHaveLength(1);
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
