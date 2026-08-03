/**
 * #845 — executeUpgradePlan / continueUpgradePlan fail closed.
 *
 * No fleet agent implements the `upgrade` command (agents/skyone/agent.sh
 * has no matching case), so a scheduled upgrade would previously enqueue a
 * skynet.command_queue row that is fetched and silently discarded. These
 * tests pin the fix: both functions now throw UpgradeNotAgentExecutableError
 * before performing any write, instead of reporting success for an
 * operation that provably does nothing. See __tests__/lib/upgrade-command-
 * executable.test.ts for the static drift guard on the command list itself.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { mockQuery, mockWithTransaction } from '@/lib/test-utils';
import {
  executeUpgradePlan,
  continueUpgradePlan,
  UpgradeNotAgentExecutableError,
} from '@/lib/upgrade-planner';

const PLANNED_PLAN_ROW = {
  id: 1,
  name: 'test plan',
  target_version: 'v2.7.0',
  strategy: 'rolling',
  node_ids: ['node-1', 'node-2'],
  status: 'planned',
};

const IN_PROGRESS_PLAN_ROW = { ...PLANNED_PLAN_ROW, status: 'in_progress' };

describe('upgrade-planner fails closed on scheduling (#845)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockWithTransaction.mockReset();
  });

  it('executeUpgradePlan refuses with UpgradeNotAgentExecutableError and writes nothing to command_queue', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [PLANNED_PLAN_ROW], rowCount: 1 });

    await expect(executeUpgradePlan(1, 'tester')).rejects.toThrow(
      UpgradeNotAgentExecutableError
    );

    // withTransaction is the only place either function writes to
    // command_queue; never reaching it is the proof nothing was enqueued.
    expect(mockWithTransaction).not.toHaveBeenCalled();
    // Only the initial plan lookup ran — no node lookup, no writes.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('continueUpgradePlan refuses with UpgradeNotAgentExecutableError and writes nothing to command_queue', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [IN_PROGRESS_PLAN_ROW], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [{ node_id: 'node-2', client_version: 'v2.6.0' }],
      });

    await expect(continueUpgradePlan(1, 'tester')).rejects.toThrow(
      UpgradeNotAgentExecutableError
    );

    expect(mockWithTransaction).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('the refusal message names the actual cause, not a generic failure', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [PLANNED_PLAN_ROW], rowCount: 1 });

    await expect(executeUpgradePlan(1, 'tester')).rejects.toThrow(
      /no fleet agent implements the 'upgrade' command/
    );
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [PLANNED_PLAN_ROW], rowCount: 1 });
    await expect(executeUpgradePlan(1, 'tester')).rejects.toThrow(/#845/);
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [PLANNED_PLAN_ROW], rowCount: 1 });
    await expect(executeUpgradePlan(1, 'tester')).rejects.toThrow(/#450/);
  });
});
