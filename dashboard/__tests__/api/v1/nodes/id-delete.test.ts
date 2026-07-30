/**
 * DELETE /api/v1/nodes/[id] — success path + audit trail (#812).
 *
 * The admin/permission gate itself is covered by
 * __tests__/api/nodes-admin-gate.test.ts (#546); this file exercises the
 * full deactivate flow (the withTransaction body) and asserts that
 * node.delete is now recorded via auditLog(), which previously left no
 * trail beyond an application log line.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DELETE } from '@/app/api/v1/nodes/[id]/route';
import { createMockRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const ADMIN_HEADERS = { Authorization: 'Bearer test_master_key_12345' };

function req() {
  return createMockRequest('DELETE', `http://localhost/api/v1/nodes/${NODE_ID}`, {
    headers: ADMIN_HEADERS,
  });
}

describe('DELETE /api/v1/nodes/[id] — deactivate + audit trail (#812)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deactivates the node and writes a node.delete audit entry', async () => {
    // 1) node existence check, 2) recent-metrics check — both via query()
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'victim', is_active: true }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // no recent metrics
      .mockResolvedValueOnce({ rows: [] }); // auditLog() INSERT INTO skynet.audit_log

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({
          rows: [{ id: NODE_ID, name: 'victim', is_active: false, updated_at: new Date().toISOString() }],
        }),
      };
      return fn(mockClient);
    });

    const res = await DELETE(req(), { params: Promise.resolve({ id: NODE_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.node.isActive).toBe(false);

    const auditCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCall).toBeDefined();
    const [, params] = auditCall as [string, any[]];
    expect(params[1]).toBe('node.delete'); // action
    expect(params[3]).toBe(NODE_ID); // target_id
    expect(params[4]).toBe('victim'); // target_name
  });

  it('does not fail the deactivation when the audit log write fails, but surfaces it (#892)', async () => {
    mockQuery.mockReset();
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('audit_log insert failed'));
      }
      if (sql.includes('SELECT id, name, is_active FROM skynet.nodes')) {
        return Promise.resolve({ rows: [{ id: NODE_ID, name: 'victim', is_active: true }], rowCount: 1 });
      }
      // includes the fallback INSERT INTO skynet.alerts
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({
          rows: [{ id: NODE_ID, name: 'victim', is_active: false, updated_at: new Date().toISOString() }],
        }),
      };
      return fn(mockClient);
    });

    const res = await DELETE(req(), { params: Promise.resolve({ id: NODE_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // #892: deactivation already committed inside withTransaction() above —
    // aborting here would misreport that as a failure. The response instead
    // says the audit trail is degraded.
    expect(body.auditWarning).toMatch(/audit log entry failed to record/);

    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
  });
});
