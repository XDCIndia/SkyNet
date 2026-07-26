import { describe, it, expect, beforeEach } from 'vitest';
import { getLog } from '@/services/compliance-log';
import { mockQuery } from '@/lib/test-utils';

// The first getLog() call also runs ensureTable() DDL; subsequent calls skip
// it (module-level flag). Locate the SELECT statement instead of relying on
// call indexes.
function selectCall(): [string, unknown[]] {
  const call = mockQuery.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.compliance_log')
  );
  expect(call).toBeDefined();
  return call as [string, unknown[]];
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('compliance-log: getLog parameter binding (#356)', () => {
  it('binds limit as a $n parameter instead of interpolating it', async () => {
    await getLog({ actor: 'admin', action: 'node_deleted', limit: 25 });

    const [sql, params] = selectCall();
    expect(sql).toContain('actor = $1');
    expect(sql).toContain('action = $2');
    expect(sql).toContain('LIMIT $3');
    expect(sql).not.toContain('LIMIT 25');
    expect(params).toEqual(['admin', 'node_deleted', 25]);
  });

  it('uses $1 for the limit when no filters are given', async () => {
    await getLog();

    const [sql, params] = selectCall();
    expect(sql).toContain('LIMIT $1');
    expect(params).toEqual([100]);
  });

  it('keeps a malicious limit value out of the SQL text', async () => {
    await getLog({ limit: '10; DROP TABLE nodes; --' as unknown as number });

    const [sql, params] = selectCall();
    expect(sql).not.toContain('DROP TABLE');
    expect(sql).toMatch(/LIMIT \$\d+/);
    // Non-numeric input falls back to the default limit, bound as a param.
    expect(params[params.length - 1]).toBe(100);
  });

  it('clamps out-of-range limits to a sane bound', async () => {
    await getLog({ limit: 999999 });

    const [, params] = selectCall();
    expect(params[params.length - 1]).toBe(1000);
  });
});
