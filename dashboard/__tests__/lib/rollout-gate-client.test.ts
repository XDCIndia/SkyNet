/**
 * Tests for lib/rollout-gate-client.ts — the fetch wrappers issue #415 adds
 * so the /upgrades UI can surface the #731 rollout gate engine (which
 * previously had zero consumers) and drive the existing continue/cancel
 * plan actions from #780. `fetch` is mocked; the actual route behaviour is
 * covered by __tests__/api/v1/rollout-gate.test.ts and
 * __tests__/lib/upgrades.test.ts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  fetchGateHistory,
  evaluateGate,
  continueUpgradePlan,
  cancelUpgradePlan,
  type GateHistoryEntry,
} from '@/lib/rollout-gate-client';

const AUTH = { Authorization: 'Bearer dev-local-key-1' };

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const HISTORY_ROW: GateHistoryEntry = {
  id: 3,
  plan_id: 7,
  cohort: 'canary',
  status: 'passed',
  node_ids: ['node-a'],
  thresholds: null,
  results: { status: 'passed', total: 1, healthy: 1, healthyPercent: 100, referenceTip: 1000, perNode: [] },
  healthy_percent: 100,
  evaluated_at: new Date().toISOString(),
  evaluated_by: 'api',
  notes: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

describe('fetchGateHistory', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it('GETs the plan gate endpoint and returns the rows', async () => {
    (fetch as any).mockResolvedValueOnce(jsonResponse({ success: true, data: [HISTORY_ROW] }));

    const rows = await fetchGateHistory(7, AUTH);

    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/upgrades/plans/7/gate',
      expect.objectContaining({ headers: AUTH, cache: 'no-store' })
    );
    expect(rows).toEqual([HISTORY_ROW]);
  });

  it('returns [] when the route has no data yet', async () => {
    (fetch as any).mockResolvedValueOnce(jsonResponse({ success: true, data: [] }));
    expect(await fetchGateHistory(7, AUTH)).toEqual([]);
  });

  it('throws the server error message on failure', async () => {
    (fetch as any).mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'rollout_health_gates table missing — run migration 180' }, 503)
    );
    await expect(fetchGateHistory(7, AUTH)).rejects.toThrow('run migration 180');
  });
});

describe('evaluateGate', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it('POSTs to the plan gate endpoint with the cohort body and auth header', async () => {
    (fetch as any).mockResolvedValueOnce(jsonResponse({ success: true, data: HISTORY_ROW }, 201));

    const entry = await evaluateGate(7, { cohort: 'canary' }, AUTH);

    expect(fetch).toHaveBeenCalledWith('/api/v1/upgrades/plans/7/gate', {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cohort: 'canary' }),
    });
    expect(entry).toEqual(HISTORY_ROW);
  });

  it('surfaces a 403 (non-admin key) as a thrown error', async () => {
    (fetch as any).mockResolvedValueOnce(jsonResponse({ error: 'Forbidden' }, 403));
    await expect(evaluateGate(7, {}, AUTH)).rejects.toThrow();
  });

  it('reports a halted verdict from a fail-closed evaluation', async () => {
    const halted = { ...HISTORY_ROW, status: 'halted' as const, healthy_percent: 0 };
    (fetch as any).mockResolvedValueOnce(jsonResponse({ success: true, data: halted }, 201));
    const entry = await evaluateGate(7, { cohort: 'fleet' }, AUTH);
    expect(entry.status).toBe('halted');
  });
});

describe('continueUpgradePlan', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it('POSTs to the existing /api/v1/upgrade-plans/[id]/continue endpoint (#780)', async () => {
    (fetch as any).mockResolvedValueOnce(
      jsonResponse({ ok: true, message: 'Continued', planId: 7, completed: false, nextBatchSize: 1, remaining: 2 })
    );

    const result = await continueUpgradePlan(7, AUTH);

    expect(fetch).toHaveBeenCalledWith('/api/v1/upgrade-plans/7/continue', { method: 'POST', headers: AUTH });
    expect(result.completed).toBe(false);
    expect(result.remaining).toBe(2);
  });

  it('throws with the route error detail on failure', async () => {
    (fetch as any).mockResolvedValueOnce(
      jsonResponse({ error: 'Failed to continue upgrade plan', detail: 'Plan is paused, cannot continue' }, 409)
    );
    await expect(continueUpgradePlan(7, AUTH)).rejects.toThrow('Plan is paused, cannot continue');
  });
});

describe('cancelUpgradePlan', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it('POSTs to the existing /api/v1/upgrade-plans/[id]/cancel endpoint (#780)', async () => {
    (fetch as any).mockResolvedValueOnce(jsonResponse({ ok: true, planId: 7 }));

    const result = await cancelUpgradePlan(7, AUTH);

    expect(fetch).toHaveBeenCalledWith('/api/v1/upgrade-plans/7/cancel', { method: 'POST', headers: AUTH });
    expect(result.ok).toBe(true);
  });

  it('throws on an already-terminal plan', async () => {
    (fetch as any).mockResolvedValueOnce(
      jsonResponse({ error: 'Failed to cancel upgrade plan', detail: 'Plan is already completed' }, 409)
    );
    await expect(cancelUpgradePlan(7, AUTH)).rejects.toThrow('Plan is already completed');
  });
});
