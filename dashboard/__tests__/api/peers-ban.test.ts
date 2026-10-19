/**
 * POST/DELETE /api/peers/ban — audit trail (#812) and fail-closed audit
 * writes (#892).
 *
 * services/audit-log.ts declares 'peer.ban' / 'peer.unban' as tracked
 * AuditActions; this covers the wiring plus the #892 policy for this route:
 * the ban/unban row and its audit entry now commit in the same transaction
 * (withTransaction), so a failing audit write rolls back the ban/unban too
 * instead of leaving it un-audited. See services/audit-log.ts auditLogTx()
 * and the comment in app/api/peers/ban/route.ts for why this call site can
 * safely fail closed (the mutation is a single statement that has not
 * committed yet), unlike node.delete/peer.inject.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST, DELETE } from '@/app/api/v1/peers/ban/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

const ENODE = `enode://${'ab'.repeat(64)}@10.0.0.1:30303`;

// Route through a fake PoolClient backed by mockQuery so existing
// `mockQuery.mockImplementation` assertions on the INSERT/DELETE + audit SQL
// keep working unchanged.
function wireTransaction() {
  mockWithTransaction.mockImplementation(async (fn: any) => fn({ query: mockQuery }));
}

describe('POST /api/peers/ban — audit trail (#812) + fail-closed audit (#892)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    wireTransaction();
  });

  it('bans the peer and writes a peer.ban audit entry', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.banned_peers')) {
        return Promise.resolve({ rows: [{ id: 1, enode: ENODE, reason: 'test' }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/peers/ban', {
      body: { enode: ENODE, reason: 'test' },
    });
    const res = await POST(req);
    expect(res.status).toBe(201);

    const auditCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCall).toBeDefined();
    const [, params] = auditCall as [string, any[]];
    expect(params[1]).toBe('peer.ban');
    expect(params[3]).toBe(ENODE);
  });

  it('#892: fails closed (500) and never leaves the peer un-audited when the audit write fails', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('audit_log insert failed'));
      }
      if (sql.includes('INSERT INTO skynet.banned_peers')) {
        return Promise.resolve({ rows: [{ id: 1, enode: ENODE }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/peers/ban', {
      body: { enode: ENODE },
    });
    const res = await POST(req);
    // Refused, not a silent 201 — withTransaction() would roll back the
    // banned_peers INSERT along with the failed audit write in production.
    expect(res.status).toBe(500);

    // #892: failure is also raised as a critical alert, not just a log line.
    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
    const [, alertParams] = alertCall as [string, any[]];
    expect(alertParams[2]).toBe('audit-log-failure-peer.ban');
  });

  it('returns 409 without ever calling auditLogTx when the peer is already banned', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.banned_peers')) {
        return Promise.resolve({ rows: [], rowCount: 0 }); // ON CONFLICT DO NOTHING
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/peers/ban', {
      body: { enode: ENODE },
    });
    const res = await POST(req);
    expect(res.status).toBe(409);

    const auditCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCall).toBeUndefined();
  });
});

describe('DELETE /api/peers/ban — audit trail (#812) + fail-closed audit (#892)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wireTransaction();
  });

  it('unbans the peer and writes a peer.unban audit entry', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('DELETE FROM skynet.banned_peers')) {
        return Promise.resolve({ rows: [{ id: 1, enode: ENODE }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const req = createAuthenticatedRequest(
      'DELETE',
      `http://localhost/api/peers/ban?enode=${encodeURIComponent(ENODE)}`
    );
    const res = await DELETE(req);
    expect(res.status).toBe(200);

    const auditCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCall).toBeDefined();
    const [, params] = auditCall as [string, any[]];
    expect(params[1]).toBe('peer.unban');
  });

  it('#892: fails closed (500) when the audit write fails instead of silently unbanning', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('audit_log insert failed'));
      }
      if (sql.includes('DELETE FROM skynet.banned_peers')) {
        return Promise.resolve({ rows: [{ id: 1, enode: ENODE }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const req = createAuthenticatedRequest(
      'DELETE',
      `http://localhost/api/peers/ban?enode=${encodeURIComponent(ENODE)}`
    );
    const res = await DELETE(req);
    expect(res.status).toBe(500);

    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
  });
});
