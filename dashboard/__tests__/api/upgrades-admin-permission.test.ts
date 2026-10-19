/**
 * Regression test for #976.
 *
 * dashboard/app/api/upgrades/** (the unversioned upgrade-plan routes) called
 * authenticateRequest() but never hasPermission() — any valid credential,
 * including a node-scoped agent key minted with permissions like
 * ['heartbeat', 'metrics'], could POST /api/upgrades, PATCH /api/upgrades,
 * and drive /api/upgrades/[id]/{execute,cancel,pause,resume,continue} to
 * control fleet-wide rollouts. Separately, GET /api/upgrades had no auth
 * call at all, so it was a fully unauthenticated read (including the
 * operator `notes` column) for anyone who could reach it.
 *
 * This mirrors the convention already in app/api/v1/upgrades/route.ts:
 * mutations require hasPermission(auth, 'admin'); GET requires auth unless
 * isDashboardReadRequest() (a same-origin browser read with no Authorization
 * header).
 *
 * PR #994 follow-up: an earlier version of this fix also swapped
 * authenticateRequest() for a `isDashboardReadRequest()`-gated check on four
 * other GET routes — [id]/audit, [id]/logs, [id]/progress, and review — which
 * made them reachable with *no credential at all* from any origin, not just
 * the dashboard's own same-origin fetches (isDashboardReadRequest only checks
 * for an absent Authorization header, which any anonymous caller can trivially
 * satisfy). Those four routes are read-only-facing but expose fleet-wide
 * upgrade state and operator audit detail, and every caller that needs them
 * already sends Authorization, so relaxing them bought nothing and was
 * reverted. The tests below pin their auth behavior back to unconditional
 * authenticateRequest(), matching `main`.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listUpgrades, POST as createUpgrade, PATCH as patchUpgrade } from '@/app/api/v1/upgrade-plans/route';
import { GET as auditUpgrade } from '@/app/api/v1/upgrade-plans/[id]/audit/route';
import { GET as logsUpgrade } from '@/app/api/v1/upgrade-plans/[id]/logs/route';
import { GET as progressUpgrade } from '@/app/api/v1/upgrade-plans/[id]/progress/route';
import { GET as reviewUpgrades } from '@/app/api/v1/upgrade-plans/review/route';
import { POST as executeUpgrade } from '@/app/api/v1/upgrade-plans/[id]/execute/route';
import { POST as cancelUpgrade } from '@/app/api/v1/upgrade-plans/[id]/cancel/route';
import { POST as pauseUpgrade } from '@/app/api/v1/upgrade-plans/[id]/pause/route';
import { POST as resumeUpgrade } from '@/app/api/v1/upgrade-plans/[id]/resume/route';
import { POST as continueUpgrade } from '@/app/api/v1/upgrade-plans/[id]/continue/route';
import { createMockRequest, createAuthenticatedRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

vi.mock('@/lib/upgrade-planner', () => ({
  executeUpgradePlan: vi.fn().mockResolvedValue({
    planId: 1,
    status: 'in_progress',
    nodesQueued: 1,
  }),
  cancelUpgradePlan: vi.fn().mockResolvedValue({ planId: 1, status: 'cancelled' }),
  pauseUpgradePlan: vi.fn().mockResolvedValue({ planId: 1, status: 'paused' }),
  resumeUpgradePlan: vi.fn().mockResolvedValue({ planId: 1, status: 'in_progress' }),
  continueUpgradePlan: vi.fn().mockResolvedValue({ planId: 1, status: 'in_progress' }),
}));

import { executeUpgradePlan, cancelUpgradePlan, pauseUpgradePlan, resumeUpgradePlan, continueUpgradePlan } from '@/lib/upgrade-planner';

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

// authenticateRequest -> skynet.api_keys lookup, then last_used_at touch.
function asNodeScopedKey(permissions: string[]) {
  mockPgPool.query
    .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions }] })
    .mockResolvedValueOnce({ rows: [] });
}

describe('#976 — /api/upgrades mutation routes require admin permission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPgPool.query.mockReset();
    mockPgPool.query.mockResolvedValue({ rows: [] });
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('POST /api/upgrades returns 403 for a node-scoped key without admin permission', async () => {
    asNodeScopedKey(['heartbeat', 'metrics']);

    const res = await createUpgrade(
      createMockRequest('POST', '/api/upgrades', {
        headers: { Authorization: 'Bearer node_scoped_key' },
        body: {
          name: 'test plan',
          targetVersion: 'v2.6.8',
          strategy: 'rolling',
          nodeIds: ['n1'],
        },
      })
    );

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('Admin permission required');
  });

  it('POST /api/upgrades/1/execute returns 403 for a node-scoped key without admin permission', async () => {
    asNodeScopedKey(['heartbeat', 'metrics']);

    const res = await executeUpgrade(
      createMockRequest('POST', '/api/upgrades/1/execute', {
        headers: { Authorization: 'Bearer node_scoped_key' },
      }),
      ctx('1')
    );

    expect(res.status).toBe(403);
    // The permission gate must short-circuit before the plan is touched.
    expect(executeUpgradePlan).not.toHaveBeenCalled();
  });

  it('a master ("*" permission) key gets past the admin gate on execute', async () => {
    const res = await executeUpgrade(
      createAuthenticatedRequest('POST', '/api/upgrades/1/execute'),
      ctx('1')
    );

    expect(res.status).not.toBe(403);
    expect(executeUpgradePlan).toHaveBeenCalledWith(1, expect.any(String));
  });

  it('GET /api/upgrades with an invalid bearer token returns 401', async () => {
    // No matching row for a bad token -> authenticateRequest returns invalid.
    const res = await listUpgrades(
      createMockRequest('GET', '/api/upgrades', {
        headers: { Authorization: 'Bearer not-a-real-key' },
      })
    );

    expect(res.status).toBe(401);
  });

  it('GET /api/upgrades with no Authorization header still works (dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await listUpgrades(createMockRequest('GET', '/api/upgrades'));

    expect(res.status).toBe(200);
  });

  it('PATCH /api/upgrades returns 403 for a node-scoped key without admin permission', async () => {
    asNodeScopedKey(['heartbeat', 'metrics']);

    const res = await patchUpgrade(
      createMockRequest('PATCH', '/api/upgrades', {
        headers: { Authorization: 'Bearer node_scoped_key' },
        body: { id: 1, status: 'cancelled' },
      })
    );

    expect(res.status).toBe(403);
  });

  it.each([
    ['cancel', () => cancelUpgrade(createMockRequest('POST', '/api/upgrades/1/cancel', { headers: { Authorization: 'Bearer node_scoped_key' } }), ctx('1')), cancelUpgradePlan],
    ['pause', () => pauseUpgrade(createMockRequest('POST', '/api/upgrades/1/pause', { headers: { Authorization: 'Bearer node_scoped_key' } }), ctx('1')), pauseUpgradePlan],
    ['resume', () => resumeUpgrade(createMockRequest('POST', '/api/upgrades/1/resume', { headers: { Authorization: 'Bearer node_scoped_key' } }), ctx('1')), resumeUpgradePlan],
    ['continue', () => continueUpgrade(createMockRequest('POST', '/api/upgrades/1/continue', { headers: { Authorization: 'Bearer node_scoped_key' } }), ctx('1')), continueUpgradePlan],
  ] as const)('POST /api/upgrades/1/%s returns 403 for a node-scoped key without admin permission', async (_name, run, planFn) => {
    asNodeScopedKey(['heartbeat', 'metrics']);

    const res = await run();

    expect(res.status).toBe(403);
    expect(planFn).not.toHaveBeenCalled();
  });

  // --- Read-endpoint auth, restored to match `main` (see file header) -----
  //
  // [id]/audit, [id]/logs, [id]/progress, and review must reject a request
  // with no credential at all — unlike the top-level GET /api/upgrades list,
  // these were never a same-origin "dashboard read" exception on `main`, and
  // that exception must not be reintroduced for them.
  it.each([
    ['audit', () => auditUpgrade(createMockRequest('GET', '/api/upgrades/1/audit'), ctx('1'))],
    ['logs', () => logsUpgrade(createMockRequest('GET', '/api/upgrades/1/logs'), ctx('1'))],
    ['progress', () => progressUpgrade(createMockRequest('GET', '/api/upgrades/1/progress'), ctx('1'))],
    ['review', () => reviewUpgrades(createMockRequest('GET', '/api/upgrades/review'))],
  ] as const)('GET /api/upgrades .../%s with no Authorization header returns 401 (matches main)', async (_name, run) => {
    const res = await run();

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe('Missing Authorization header');
  });

  it.each([
    ['audit', () => auditUpgrade(createMockRequest('GET', '/api/upgrades/1/audit', { headers: { Authorization: 'Bearer not-a-real-key' } }), ctx('1'))],
    ['logs', () => logsUpgrade(createMockRequest('GET', '/api/upgrades/1/logs', { headers: { Authorization: 'Bearer not-a-real-key' } }), ctx('1'))],
    ['progress', () => progressUpgrade(createMockRequest('GET', '/api/upgrades/1/progress', { headers: { Authorization: 'Bearer not-a-real-key' } }), ctx('1'))],
    ['review', () => reviewUpgrades(createMockRequest('GET', '/api/upgrades/review', { headers: { Authorization: 'Bearer not-a-real-key' } }))],
  ] as const)('GET /api/upgrades .../%s with an invalid bearer token returns 401', async (_name, run) => {
    const res = await run();

    expect(res.status).toBe(401);
  });
});
