/**
 * Tests for the #751 runbook API surface — operator-authed routes exposing
 * the runbook engine: listing, toggles, approval-gate decisions, rollback,
 * playbook proposals and agent/operator-initiated runs.
 *
 * The engine itself is mocked; engine behavior is covered by
 * __tests__/services/runbook-engine.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createAuthenticatedRequest, createMockRequest } from '@/lib/test-utils';

const engine = vi.hoisted(() => ({
  listRunbooks: vi.fn(),
  listRuns: vi.fn(),
  setRunbookState: vi.fn(),
  approveRun: vi.fn(),
  rejectRun: vi.fn(),
  rollbackRun: vi.fn(),
  proposePlaybooks: vi.fn(),
  startManualRun: vi.fn(),
}));

vi.mock('@/services/runbook-engine', () => engine);

import { GET as listRunbooksRoute } from '@/app/api/v1/runbooks/route';
import { GET as listRunsRoute } from '@/app/api/v1/runbooks/runs/route';
import { POST as toggleRoute } from '@/app/api/v1/runbooks/[id]/toggle/route';
import { POST as decisionRoute } from '@/app/api/v1/runbooks/runs/[id]/[decision]/route';
import { POST as rollbackRoute } from '@/app/api/v1/runbooks/runs/[id]/rollback/route';
import { GET as proposeRoute } from '@/app/api/v1/runbooks/propose/route';
import { POST as manualRunRoute } from '@/app/api/v1/runbooks/[id]/run/route';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/v1/runbooks (#751)', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await listRunbooksRoute(createMockRequest('GET', '/api/v1/runbooks'));
    expect(res.status).toBe(401);
    expect(engine.listRunbooks).not.toHaveBeenCalled();
  });

  it('returns runbooks and only the active runs', async () => {
    engine.listRunbooks.mockResolvedValueOnce([{ id: 'rb-1', slug: 'sync-stall-recovery' }]);
    engine.listRuns.mockResolvedValueOnce([
      { id: 'run-1', status: 'awaiting_approval' },
      { id: 'run-2', status: 'completed' },
    ]);

    const res = await listRunbooksRoute(createAuthenticatedRequest('GET', '/api/v1/runbooks'));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.runbooks).toHaveLength(1);
    expect(json.data.activeRuns).toEqual([{ id: 'run-1', status: 'awaiting_approval' }]);
  });
});

describe('GET /api/v1/runbooks/runs (#751)', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await listRunsRoute(createMockRequest('GET', '/api/v1/runbooks/runs'));
    expect(res.status).toBe(401);
  });

  it('passes the limit through to the engine', async () => {
    engine.listRuns.mockResolvedValueOnce([]);
    const res = await listRunsRoute(
      createAuthenticatedRequest('GET', '/api/v1/runbooks/runs?limit=10')
    );
    expect(res.status).toBe(200);
    expect(engine.listRuns).toHaveBeenCalledWith(10);
  });
});

describe('POST /api/v1/runbooks/[id]/toggle (#751)', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await toggleRoute(
      createMockRequest('POST', '/api/v1/runbooks/rb-1/toggle', { body: { mode: 'live' } }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(401);
  });

  it('rejects an empty update', async () => {
    const res = await toggleRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/rb-1/toggle', { body: {} }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(400);
    expect(engine.setRunbookState).not.toHaveBeenCalled();
  });

  it('applies a mode switch', async () => {
    engine.setRunbookState.mockResolvedValueOnce(true);
    const res = await toggleRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/rb-1/toggle', { body: { mode: 'live' } }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(200);
    expect(engine.setRunbookState).toHaveBeenCalledWith('rb-1', { mode: 'live' });
  });
});

describe('POST /api/v1/runbooks/runs/[id]/[decision] (#751 approval gate)', () => {
  it('rejects a decision other than approve/reject', async () => {
    const res = await decisionRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/maybe', { body: {} }),
      { params: Promise.resolve({ id: 'run-1', decision: 'maybe' }) }
    );
    expect(res.status).toBe(400);
    expect(engine.approveRun).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated approvals', async () => {
    const res = await decisionRoute(
      createMockRequest('POST', '/api/v1/runbooks/runs/run-1/approve', { body: {} }),
      { params: Promise.resolve({ id: 'run-1', decision: 'approve' }) }
    );
    expect(res.status).toBe(401);
    expect(engine.approveRun).not.toHaveBeenCalled();
  });

  it('approves with the operator name recorded for the audit trail', async () => {
    engine.approveRun.mockResolvedValueOnce({ ok: true });
    const res = await decisionRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/approve', {
        body: { by: 'sejal' },
      }),
      { params: Promise.resolve({ id: 'run-1', decision: 'approve' }) }
    );
    expect(res.status).toBe(200);
    expect(engine.approveRun).toHaveBeenCalledWith('run-1', 'sejal');
  });

  it('caps an over-long operator name instead of 500ing', async () => {
    engine.approveRun.mockResolvedValueOnce({ ok: true });
    const res = await decisionRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/approve', {
        body: { by: 'x'.repeat(500) },
      }),
      { params: Promise.resolve({ id: 'run-1', decision: 'approve' }) }
    );
    expect(res.status).toBe(200);
    expect(engine.approveRun).toHaveBeenCalledWith('run-1', 'x'.repeat(100));
  });

  it('returns 409 when the run was already decided', async () => {
    engine.rejectRun.mockResolvedValueOnce({ ok: false, error: 'Run was already decided or aborted' });
    const res = await decisionRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/reject', { body: {} }),
      { params: Promise.resolve({ id: 'run-1', decision: 'reject' }) }
    );
    expect(res.status).toBe(409);
  });
});

describe('POST /api/v1/runbooks/runs/[id]/rollback (#751)', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await rollbackRoute(
      createMockRequest('POST', '/api/v1/runbooks/runs/run-1/rollback', { body: {} }),
      { params: Promise.resolve({ id: 'run-1' }) }
    );
    expect(res.status).toBe(401);
    expect(engine.rollbackRun).not.toHaveBeenCalled();
  });

  it('rolls back with the operator name recorded', async () => {
    engine.rollbackRun.mockResolvedValueOnce({ ok: true });
    const res = await rollbackRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/rollback', {
        body: { by: 'sejal' },
      }),
      { params: Promise.resolve({ id: 'run-1' }) }
    );
    expect(res.status).toBe(200);
    expect(engine.rollbackRun).toHaveBeenCalledWith('run-1', 'sejal');
  });

  it('returns 409 when there is nothing reversible', async () => {
    engine.rollbackRun.mockResolvedValueOnce({
      ok: false,
      error: 'Nothing to roll back — no destructive action was executed (dry-run or safe steps only)',
    });
    const res = await rollbackRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/runs/run-1/rollback', { body: {} }),
      { params: Promise.resolve({ id: 'run-1' }) }
    );
    expect(res.status).toBe(409);
  });
});

describe('GET /api/v1/runbooks/propose (#751)', () => {
  it('requires a trigger_type', async () => {
    const res = await proposeRoute(
      createAuthenticatedRequest('GET', '/api/v1/runbooks/propose')
    );
    expect(res.status).toBe(400);
    expect(engine.proposePlaybooks).not.toHaveBeenCalled();
  });

  it('returns validated candidate playbooks', async () => {
    engine.proposePlaybooks.mockResolvedValueOnce([
      { id: 'rb-1', slug: 'sync-stall-recovery', validation: { ok: true, errors: [], warnings: [] } },
    ]);
    const res = await proposeRoute(
      createAuthenticatedRequest('GET', '/api/v1/runbooks/propose?trigger_type=sync_stall')
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.playbooks).toHaveLength(1);
    expect(engine.proposePlaybooks).toHaveBeenCalledWith('sync_stall');
  });
});

describe('POST /api/v1/runbooks/[id]/run (#751 agent-initiated run)', () => {
  it('requires a nodeId', async () => {
    const res = await manualRunRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/rb-1/run', { body: {} }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(400);
    expect(engine.startManualRun).not.toHaveBeenCalled();
  });

  it('starts a run and returns its id', async () => {
    engine.startManualRun.mockResolvedValueOnce({ ok: true, runId: 'run-9' });
    const res = await manualRunRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/rb-1/run', {
        body: { nodeId: 'node-1', by: 'investigation-agent' },
      }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.runId).toBe('run-9');
    expect(engine.startManualRun).toHaveBeenCalledWith('rb-1', 'node-1', 'investigation-agent');
  });

  it('returns 409 when a run is already active for the node+trigger', async () => {
    engine.startManualRun.mockResolvedValueOnce({
      ok: false,
      error: 'A run is already active for this node and trigger',
    });
    const res = await manualRunRoute(
      createAuthenticatedRequest('POST', '/api/v1/runbooks/rb-1/run', { body: { nodeId: 'node-1' } }),
      { params: Promise.resolve({ id: 'rb-1' }) }
    );
    expect(res.status).toBe(409);
  });
});
