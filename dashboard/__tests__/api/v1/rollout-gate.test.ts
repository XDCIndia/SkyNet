/**
 * Tests for the #731 rollout health-gate API surface:
 * GET/POST /api/v1/upgrades/plans/[id]/gate — canary cohort verification
 * against skynet.upgrade_plans + skynet.node_metrics, persisted to
 * skynet.rollout_health_gates (migration 180). The DB layer is mocked;
 * gate math is covered by __tests__/lib/rollout-gate.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as listGates, POST as evaluateGateRoute } from '@/app/api/v1/upgrades/plans/[id]/gate/route';
import { createMockRequest, createAuthenticatedRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

const NODE_A = '11111111-1111-1111-1111-111111111111';
const NODE_B = '22222222-2222-2222-2222-222222222222';

const PLAN = {
  id: 7,
  name: 'v2.6.8 rollout',
  target_version: 'v2.6.8',
  strategy: 'canary',
  node_ids: [NODE_A, NODE_B],
  status: 'in_progress',
};

const FRESH = new Date(Date.now() - 60_000).toISOString();

function metricRow(nodeId: string, overrides: Record<string, unknown> = {}) {
  return {
    node_id: nodeId,
    block_height: '1000',
    peer_count: 25,
    rpc_latency_ms: 120,
    is_syncing: false,
    client_version: 'XDC/v2.6.8-stable/linux-amd64/go1.21.5',
    collected_at: FRESH,
    ...overrides,
  };
}

function asNodeKey() {
  // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
  mockPgPool.query
    .mockResolvedValueOnce({
      rows: [{ node_id: 'node-1', permissions: ['heartbeat', 'metrics'] }],
    })
    .mockResolvedValueOnce({ rows: [] });
}

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe('GET /api/v1/upgrades/plans/[id]/gate (#731)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists gate history without auth (dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 1, plan_id: 7, status: 'passed' }] });

    const res = await listGates(createMockRequest('GET', '/api/v1/upgrades/plans/7/gate'), ctx('7'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.rollout_health_gates');
    expect(params[0]).toBe(7);
  });

  it('returns 400 for a non-numeric plan id', async () => {
    const res = await listGates(createMockRequest('GET', '/api/v1/upgrades/plans/abc/gate'), ctx('abc'));
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 503 when migration 180 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await listGates(createMockRequest('GET', '/api/v1/upgrades/plans/7/gate'), ctx('7'));
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.error).toContain('migration 180');
  });
});

describe('POST /api/v1/upgrades/plans/[id]/gate (#731)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without a token', async () => {
    const res = await evaluateGateRoute(
      createMockRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await evaluateGateRoute(
      createMockRequest('POST', '/api/v1/upgrades/plans/7/gate', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
        body: {},
      }),
      ctx('7')
    );
    expect(res.status).toBe(403);
  });

  it('returns 400 for an invalid cohort', async () => {
    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', {
        body: { cohort: 'everything' },
      }),
      ctx('7')
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 404 when the plan does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    expect(res.status).toBe(404);
  });

  it('returns 400 when the plan targets no nodes', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...PLAN, node_ids: [] }], rowCount: 1 });

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toContain('no nodes');
  });

  it('evaluates a healthy canary cohort and records a passed gate', async () => {
    const stored = { id: 3, plan_id: 7, cohort: 'canary', status: 'passed', healthy_percent: 100 };
    mockQuery
      .mockResolvedValueOnce({ rows: [PLAN], rowCount: 1 }) // plan lookup
      .mockResolvedValueOnce({ rows: [metricRow(NODE_A), metricRow(NODE_B)] }) // metrics
      .mockResolvedValueOnce({ rows: [stored], rowCount: 1 }); // insert

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('passed');

    // Insert: verdict params reflect the evaluation.
    const [insertSql, insertParams] = mockQuery.mock.calls[2];
    expect(insertSql).toContain('INSERT INTO skynet.rollout_health_gates');
    expect(insertParams[0]).toBe(7);
    expect(insertParams[1]).toBe('canary');
    expect(insertParams[2]).toBe('passed');
    expect(insertParams[6]).toBe(100);

    const results = JSON.parse(insertParams[5]);
    expect(results.perNode).toHaveLength(1); // canary default 10% of 2 nodes → 1
    expect(results.perNode[0].healthy).toBe(true);
  });

  it('records a failed gate when the fleet cohort is unhealthy', async () => {
    const stored = { id: 4, plan_id: 7, cohort: 'fleet', status: 'failed', healthy_percent: 50 };
    mockQuery
      .mockResolvedValueOnce({ rows: [PLAN], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [
          metricRow(NODE_A),
          metricRow(NODE_B, { is_syncing: true, client_version: 'XDC/v2.4.0/linux-amd64/go1.20.1' }),
        ],
      })
      .mockResolvedValueOnce({ rows: [stored], rowCount: 1 });

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', {
        body: { cohort: 'fleet', thresholds: { minHealthyPercent: 100 } },
      }),
      ctx('7')
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.status).toBe('failed');

    const [, insertParams] = mockQuery.mock.calls[2];
    expect(insertParams[1]).toBe('fleet');
    expect(insertParams[2]).toBe('failed');
    expect(insertParams[6]).toBe(50);

    const results = JSON.parse(insertParams[5]);
    const failedNode = results.perNode.find((n: any) => !n.healthy);
    expect(failedNode.reasons).toContain('node still syncing');
    expect(failedNode.reasons).toContain('target version v2.6.8 not reached');
  });

  it('fails closed with halted when no metrics exist for the cohort', async () => {
    const stored = { id: 5, plan_id: 7, cohort: 'canary', status: 'halted', healthy_percent: 0 };
    mockQuery
      .mockResolvedValueOnce({ rows: [PLAN], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [] }) // no metric rows at all
      .mockResolvedValueOnce({ rows: [stored], rowCount: 1 });

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.status).toBe('halted');

    const [, insertParams] = mockQuery.mock.calls[2];
    // Cohort nodes exist but report nothing → the gate cannot verify them
    // and halts (fail closed: never 'passed' on missing telemetry).
    expect(insertParams[2]).toBe('halted');
    expect(insertParams[6]).toBe(0);
  });

  it('returns 503 when migration 180 is not applied', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [PLAN], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [metricRow(NODE_A)] })
      .mockRejectedValueOnce(
        Object.assign(new Error('relation does not exist'), { code: '42P01' })
      );

    const res = await evaluateGateRoute(
      createAuthenticatedRequest('POST', '/api/v1/upgrades/plans/7/gate', { body: {} }),
      ctx('7')
    );
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.error).toContain('migration 180');
  });
});
