/**
 * Tests for the runbook engine correctness fixes (Issue #451):
 *   1. A failing step must mark the run 'failed' (no stranded 'running' runs).
 *   2. approveRun claims the run atomically inside a transaction — a lost
 *      race queues no restart command.
 *   3. rejectRun claims atomically with a status-guarded UPDATE.
 *   4. tickRunbooks claims due runs with a single UPDATE...RETURNING and
 *      aborts timed-out approvals with a status-guarded UPDATE.
 *
 * DB access goes through @/lib/db, mocked in lib/test-utils (mockQuery
 * serves query/queryOne/queryAll; mockWithTransaction serves withTransaction).
 * Mocks route by SQL text so tests are independent of query ordering.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  handleAlertFired,
  approveRun,
  rejectRun,
  tickRunbooks,
} from '@/services/runbook-engine';
import { mockQuery, mockWithTransaction } from '@/lib/test-utils';

const RUN_ID = 'run-111';
const NODE_ID = 'node-111';

const RUNBOOK = {
  id: 'rb-1',
  slug: 'sync-stall-recovery',
  name: 'Sync Stall Recovery',
  description: null,
  trigger_type: 'sync_stall',
  mode: 'live',
  steps: [{ action: 'run_diagnostic' }],
  approval_timeout_minutes: 15,
  is_active: true,
};

/** A run row as executeRunInner loads it (joined with the runbook). */
function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    runbook_id: RUNBOOK.id,
    node_id: NODE_ID,
    node_name: 'node-one',
    trigger_type: 'sync_stall',
    mode: 'live',
    status: 'running',
    current_step: 0,
    trigger_block_height: '100',
    pending_action: null,
    approval_requested_at: null,
    log: [],
    next_wake_at: null,
    steps: RUNBOOK.steps,
    approval_timeout_minutes: 15,
    runbook_name: RUNBOOK.name,
    ...overrides,
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockWithTransaction.mockReset();
});

// ---------------------------------------------------------------------------
// #451 finding 1 — failed step must not strand the run in 'running'
// ---------------------------------------------------------------------------

describe('executeRun failure handling', () => {
  it('marks the run failed when a step throws', async () => {
    const updates: { sql: string; params: unknown[] }[] = [];
    mockQuery.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM skynet.runbooks WHERE trigger_type')) {
        return Promise.resolve([RUNBOOK]); // queryAll
      }
      if (sql.includes('FROM skynet.node_metrics')) {
        return Promise.resolve({ block_height: '100' }); // queryOne
      }
      if (sql.includes('INSERT INTO skynet.runbook_runs')) {
        return Promise.resolve({ id: RUN_ID }); // queryOne RETURNING id
      }
      if (sql.includes('SELECT r.*, rb.steps')) {
        return Promise.resolve(runRow()); // queryOne in executeRunInner
      }
      if (sql.includes('INSERT INTO skynet.command_queue')) {
        return Promise.reject(new Error('db down')); // step blows up
      }
      if (sql.includes('SELECT * FROM skynet.runbook_runs WHERE id')) {
        return Promise.resolve(runRow()); // queryOne in the failure handler
      }
      if (sql.includes('UPDATE skynet.runbook_runs SET')) {
        updates.push({ sql, params });
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    await handleAlertFired({
      alertId: 1,
      ruleType: 'sync_stall',
      nodeId: NODE_ID,
      nodeName: 'node-one',
      title: 'Sync stall detected',
    });

    const failUpdate = updates.find((u) => u.params.includes('failed'));
    expect(failUpdate).toBeDefined();
    // next_wake_at cleared and completed_at set so the run is fully terminal
    expect(failUpdate!.sql).toContain('next_wake_at');
    expect(failUpdate!.sql).toContain('completed_at');
  });
});

// ---------------------------------------------------------------------------
// #451 finding 2 — approveRun atomic claim in a transaction
// ---------------------------------------------------------------------------

describe('approveRun', () => {
  function setupApprove(claimRows: unknown[]) {
    const clientQuery = vi.fn((sql: string) => {
      if (sql.includes("SET status = 'running'") && sql.includes('RETURNING *')) {
        return Promise.resolve({ rows: claimRows });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });
    mockWithTransaction.mockImplementation((fn: any) => fn({ query: clientQuery }));

    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('SELECT status FROM skynet.runbook_runs')) {
        return Promise.resolve({ status: 'awaiting_approval' });
      }
      if (sql.includes('SELECT r.*, rb.steps')) {
        return Promise.resolve(runRow({ steps: [] })); // nothing left to run
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });
    return clientQuery;
  }

  it('queues exactly one restart inside the transaction on success', async () => {
    const claimed = runRow({ status: 'running', current_step: 2 });
    const clientQuery = setupApprove([claimed]);

    const result = await approveRun(RUN_ID, 'op-1');

    expect(result.ok).toBe(true);
    const inserts = clientQuery.mock.calls.filter((c: any[]) =>
      (c[0] as string).includes('INSERT INTO skynet.command_queue')
    );
    expect(inserts).toHaveLength(1);
    // the claim itself is status-guarded
    const claim = clientQuery.mock.calls[0]?.[0] as string | undefined;
    expect(claim).toBeDefined();
    expect(claim).toContain("status = 'awaiting_approval'");
  });

  it('queues no restart when the claim loses the race', async () => {
    const clientQuery = setupApprove([]); // concurrent approve/abort won

    const result = await approveRun(RUN_ID, 'op-1');

    expect(result.ok).toBe(false);
    const inserts = clientQuery.mock.calls.filter((c: any[]) =>
      (c[0] as string).includes('INSERT INTO skynet.command_queue')
    );
    expect(inserts).toHaveLength(0);
  });

  it('rejects without touching the DB when the run is not awaiting approval', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('SELECT status FROM skynet.runbook_runs')) {
        return Promise.resolve({ status: 'aborted' });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const result = await approveRun(RUN_ID, 'op-1');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('aborted');
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #451 finding 2 — rejectRun atomic claim
// ---------------------------------------------------------------------------

describe('rejectRun', () => {
  it('uses a status-guarded UPDATE and reports a lost race', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('SELECT status FROM skynet.runbook_runs')) {
        return Promise.resolve({ status: 'awaiting_approval' });
      }
      if (sql.includes("SET status = 'rejected'")) {
        return Promise.resolve({ rows: [], rowCount: 0 }); // lost the race
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const result = await rejectRun(RUN_ID, 'op-2');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('already decided');
    const claim = mockQuery.mock.calls.find((c: any[]) =>
      (c[0] as string).includes("SET status = 'rejected'")
    );
    expect(claim[0]).toContain("status = 'awaiting_approval'");
  });

  it('marks the run rejected when the claim wins', async () => {
    const updates: string[] = [];
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('SELECT status FROM skynet.runbook_runs')) {
        return Promise.resolve({ status: 'awaiting_approval' });
      }
      if (sql.includes("SET status = 'rejected'")) {
        return Promise.resolve({
          rows: [{ id: RUN_ID, current_step: 1, log: [] }],
          rowCount: 1,
        });
      }
      if (sql.includes('UPDATE skynet.runbook_runs SET')) {
        updates.push(sql);
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const result = await rejectRun(RUN_ID, 'op-2');

    expect(result.ok).toBe(true);
    expect(updates.some((s) => s.includes('log'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #451 findings 3 + 2 — tickRunbooks atomic resume claim and guarded abort
// ---------------------------------------------------------------------------

describe('tickRunbooks', () => {
  function setupTick(opts: { dueIds?: { id: string }[]; timedOut?: unknown[]; abortRowCount?: number }) {
    const aborts: string[] = [];
    const logUpdates: string[] = [];
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO skynet.runbooks')) {
        return Promise.resolve({ rows: [], rowCount: 0 }); // template seed
      }
      if (sql.includes('SET next_wake_at = NULL') && sql.includes('RETURNING id')) {
        return Promise.resolve(opts.dueIds ?? []); // queryAll — atomic claim
      }
      if (sql.includes('approval_timeout_minutes') && sql.includes('FROM skynet.runbook_runs r')) {
        return Promise.resolve(opts.timedOut ?? []); // queryAll — timed out
      }
      if (sql.includes("SET status = 'aborted'")) {
        aborts.push(sql);
        return Promise.resolve({ rows: [], rowCount: opts.abortRowCount ?? 1 });
      }
      if (sql.includes('UPDATE skynet.runbook_runs SET')) {
        logUpdates.push(sql);
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      if (sql.includes('SELECT r.*, rb.steps')) {
        return Promise.resolve(runRow({ steps: [] }));
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    return { aborts, logUpdates };
  }

  it('claims due runs with a single atomic UPDATE...RETURNING (no SELECT-then-UPDATE)', async () => {
    setupTick({ dueIds: [] });

    await tickRunbooks();

    const sqlCalls = mockQuery.mock.calls.map((c: any[]) => c[0] as string);
    const claim = sqlCalls.find(
      (s) => s.includes('SET next_wake_at = NULL') && s.includes('RETURNING id')
    );
    expect(claim).toBeDefined();
    expect(claim!.trimStart()).toMatch(/^UPDATE/);
    // no separate unguarded "clear next_wake_at by id" update
    expect(
      sqlCalls.some((s) => s.includes('SET next_wake_at = NULL') && !s.includes('RETURNING'))
    ).toBe(false);
  });

  it('aborts timed-out approvals with a status guard', async () => {
    const timedOut = [runRow({ status: 'awaiting_approval', current_step: 1 })];
    const { aborts, logUpdates } = setupTick({ timedOut, abortRowCount: 1 });

    await tickRunbooks();

    expect(aborts).toHaveLength(1);
    expect(aborts[0]).toContain("status = 'awaiting_approval'");
    expect(logUpdates.length).toBeGreaterThan(0); // audit log written
  });

  it('does not touch a run whose abort lost the race to an approve', async () => {
    const timedOut = [runRow({ status: 'awaiting_approval', current_step: 1 })];
    const { aborts, logUpdates } = setupTick({ timedOut, abortRowCount: 0 });

    await tickRunbooks();

    expect(aborts).toHaveLength(1);
    expect(logUpdates).toHaveLength(0); // no log write for a run we did not abort
  });
});
