/**
 * POST/DELETE /api/peers/ban — audit trail (#812).
 *
 * services/audit-log.ts declares 'peer.ban' / 'peer.unban' as tracked
 * AuditActions, but neither route called auditLog(). This covers the wiring.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST, DELETE } from '@/app/api/peers/ban/route';
import { createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const ENODE = `enode://${'ab'.repeat(64)}@10.0.0.1:30303`;

describe('POST /api/peers/ban — audit trail (#812)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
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

  it('does not fail the ban when the audit log write fails', async () => {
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
    expect(res.status).toBe(201);
  });
});

describe('DELETE /api/peers/ban — audit trail (#812)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
