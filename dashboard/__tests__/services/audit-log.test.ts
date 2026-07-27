import { describe, it, expect, beforeEach } from 'vitest';
import { getAuditLog } from '@/services/audit-log';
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
