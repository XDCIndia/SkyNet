/**
 * #845 — /api/upgrades/[id]/{execute,continue} refuse to schedule an upgrade
 * no fleet agent can execute.
 *
 * lib/upgrade-planner.ts enqueues command = 'upgrade' into
 * skynet.command_queue; agents/skyone/agent.sh has no handler for it (only
 * `restart`, `update` and `add_peers`), so the row is fetched and silently
 * discarded. These routes must now return a 4xx that names the real cause
 * instead of reporting success, and must not write anything to
 * command_queue. See __tests__/lib/upgrade-planner-refusal.test.ts for the
 * unit-level coverage of lib/upgrade-planner.ts itself.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { POST as executeUpgrade } from '@/app/api/v1/upgrade-plans/[id]/execute/route';
import { POST as continueUpgrade } from '@/app/api/v1/upgrade-plans/[id]/continue/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

const PLANNED_PLAN_ROW = {
  id: 1,
  name: 'test plan',
  target_version: 'v2.7.0',
  strategy: 'rolling',
  node_ids: ['node-1', 'node-2'],
  status: 'planned',
};

const IN_PROGRESS_PLAN_ROW = { ...PLANNED_PLAN_ROW, status: 'in_progress' };

describe('#845 — upgrade scheduling routes fail closed', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockWithTransaction.mockReset();
  });

  it('POST /api/upgrades/1/execute returns 501 and names the real cause', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [PLANNED_PLAN_ROW], rowCount: 1 });

    const res = await executeUpgrade(
      createAuthenticatedRequest('POST', '/api/upgrades/1/execute'),
      ctx('1')
    );

    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.detail).toMatch(/no fleet agent implements the 'upgrade' command/);
    expect(body.detail).toContain('#845');
    expect(body.detail).toContain('#450');
    // Nothing was written: withTransaction (the only command_queue write
    // path for these functions) was never entered.
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('POST /api/upgrades/1/continue returns 501 and names the real cause', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [IN_PROGRESS_PLAN_ROW], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ node_id: 'node-2', client_version: 'v2.6.0' }],
      });

    const res = await continueUpgrade(
      createAuthenticatedRequest('POST', '/api/upgrades/1/continue'),
      ctx('1')
    );

    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.detail).toMatch(/no fleet agent implements the 'upgrade' command/);
    expect(body.detail).toContain('#845');
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });
});
