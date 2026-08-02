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
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listUpgrades, POST as createUpgrade } from '@/app/api/upgrades/route';
import { POST as executeUpgrade } from '@/app/api/upgrades/[id]/execute/route';
import { createMockRequest, createAuthenticatedRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

vi.mock('@/lib/upgrade-planner', () => ({
  executeUpgradePlan: vi.fn().mockResolvedValue({
    planId: 1,
    status: 'in_progress',
    nodesQueued: 1,
  }),
}));

import { executeUpgradePlan } from '@/lib/upgrade-planner';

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
});
