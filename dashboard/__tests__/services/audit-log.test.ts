import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getAuditLog, auditLog, auditLogTx } from '@/services/audit-log';
import { mockQuery } from '@/lib/test-utils';

function dataQueryCall(): [string, unknown[]] | undefined {
  return mockQuery.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.audit_log')
  ) as [string, unknown[]] | undefined;
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('audit-log: getAuditLog parameter binding (#356)', () => {
  it('binds filter values and pagination as numbered parameters', async () => {
    await getAuditLog({
      actor: 'admin',
      action: 'node.restart',
      targetType: 'node',
      targetId: 'node-1',
      limit: 25,
      offset: 10,
    });

    const [sql, params] = dataQueryCall() ?? ['', []];
    expect(sql).toContain('actor ILIKE $1');
    expect(sql).toContain('action = $2');
    expect(sql).toContain('target_type = $3');
    expect(sql).toContain('target_id = $4');
    expect(sql).toContain('LIMIT $5');
    expect(sql).toContain('OFFSET $6');
    expect(params).toHaveLength(6);
    expect(params[0]).toBe('%admin%');
    expect(params[4]).toBe(25);
    expect(params[5]).toBe(10);
  });

  it('uses $1 for limit and $2 for offset when no filters are given', async () => {
    await getAuditLog({ limit: 10, offset: 5 });

    const [sql, params] = dataQueryCall() ?? ['', []];
    expect(sql).toContain('LIMIT $1');
    expect(sql).toContain('OFFSET $2');
    expect(params).toEqual([10, 5]);
  });
});

// =============================================================================
// #892 — a failed audit write must never be silent: it must be reported to
// the caller (auditLog returns `{ ok: false }`) and made visible (a critical
// row in skynet.alerts), not just logged.
// =============================================================================

function alertInsertCalls() {
  return mockQuery.mock.calls.filter(
    ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
  );
}

describe('auditLog() — best-effort write, visible failure (#892)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns { ok: true } and writes no alert when the insert succeeds', async () => {
    mockQuery.mockResolvedValue({ rows: [] });

    const result = await auditLog({ actor: 'admin', action: 'node.delete', targetId: 'n1' });

    expect(result).toEqual({ ok: true });
    expect(alertInsertCalls()).toHaveLength(0);
  });

  it('returns { ok: false, error } and raises a critical alert when the insert fails', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('connection terminated'));
      }
      return Promise.resolve({ rows: [] }); // the alert insert
    });

    const result = await auditLog({ actor: 'admin', action: 'node.delete', targetId: 'n1' });

    expect(result.ok).toBe(false);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error!.message).toMatch(/connection terminated/);

    const alertCalls = alertInsertCalls();
    expect(alertCalls).toHaveLength(1);
    const [sql, params] = alertCalls[0] as [string, any[]];
    expect(sql).toContain("'critical'");
    expect(params[0]).toMatch(/Audit log write failed: node\.delete/);
    expect(params[2]).toBe('audit-log-failure-node.delete');
  });

  it('still alerts (not just logs) when the table does not exist — the #812 failure mode', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('relation "skynet.audit_log" does not exist'));
      }
      return Promise.resolve({ rows: [] });
    });

    const result = await auditLog({ actor: 'admin', action: 'peer.inject', targetId: 'node-1' });

    expect(result.ok).toBe(false);
    expect(alertInsertCalls()).toHaveLength(1);
  });

  it('does not throw even if the fallback alert insert also fails (double fault)', async () => {
    mockQuery.mockRejectedValue(new Error('database unreachable'));

    await expect(
      auditLog({ actor: 'admin', action: 'node.delete', targetId: 'n1' })
    ).resolves.toEqual(
      expect.objectContaining({ ok: false })
    );
  });
});

describe('auditLogTx() — transactional write, rethrows on failure (#892)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] }); // serves the fallback alert insert
  });

  it('resolves when the client insert succeeds', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    await expect(
      auditLogTx(client, { actor: 'admin', action: 'alert.acknowledge', targetId: '1' })
    ).resolves.toBeUndefined();
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('rethrows the original error when the client insert fails, so the caller transaction rolls back', async () => {
    const original = new Error('audit_log insert failed');
    const client = { query: vi.fn().mockRejectedValue(original) };

    await expect(
      auditLogTx(client, { actor: 'admin', action: 'alert.acknowledge', targetId: '1' })
    ).rejects.toBe(original);

    // Failure is still alerted even though it fails closed.
    expect(alertInsertCalls()).toHaveLength(1);
  });
});
