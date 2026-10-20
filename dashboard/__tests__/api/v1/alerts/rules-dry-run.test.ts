/**
 * POST /api/v1/alerts/rules/dry-run (#1140, #1162, #1169)
 * Auth, validation, would-fire result, unmeasured passthrough, and the
 * "writes nothing" guarantee.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { measuredValue, unmeasured } from '@/lib/measured-contract';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const { stub } = vi.hoisted(() => ({ stub: { inputs: null as any } }));

vi.mock('@/lib/consensus-alert-inputs', async (orig) => {
  const actual = await orig<typeof import('@/lib/consensus-alert-inputs')>();
  return { ...actual, defaultConsensusInputs: new Proxy({}, { get: (_t, k) => stub.inputs[k as string] }) };
});

import { POST } from '@/app/api/v1/alerts/rules/dry-run/route';

const NOW = new Date('2026-10-20T12:00:00Z');
const unmeasuredAll = async () => unmeasured<any>('nothing stubbed');

function setInputs(over: Record<string, unknown> = {}) {
  stub.inputs = {
    chainId: 50,
    now: () => NOW,
    penaltyEvents: unmeasuredAll,
    timeoutRate: vi.fn(unmeasuredAll),
    liveQuorum: unmeasuredAll,
    gapBlocks: unmeasuredAll,
    chainHead: unmeasuredAll,
    sealingRows: unmeasuredAll,
    registeredAddresses: unmeasuredAll,
    ...over,
  };
}

const post = (body: unknown) =>
  POST(createAuthenticatedRequest('POST', '/api/v1/alerts/rules/dry-run', { body: body as any }), { params: Promise.resolve({}) } as any);

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  setInputs();
});

describe('POST /api/v1/alerts/rules/dry-run', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await POST(
      createMockRequest('POST', '/api/v1/alerts/rules/dry-run', { body: { conditionType: 'chain_tip_stale' } }),
      { params: Promise.resolve({}) } as any
    );
    expect(res.status).toBe(401);
  });

  it('rejects a non-consensus condition type', async () => {
    const res = await post({ conditionType: 'cpu_usage', thresholdValue: 90 });
    expect(res.status).toBe(400);
  });

  it('returns wouldFire with the sampled values and writes nothing', async () => {
    setInputs({
      chainHead: async () => measuredValue({ chainId: 50, number: 99, timestampMs: NOW.getTime() - 900_000 }),
    });

    const res = await post({ conditionType: 'chain_tip_stale', thresholdValue: 300 });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.wouldFire).toBe(true);
    expect(json.data.sampled.ageSeconds).toBe(900);
    const writes = mockQuery.mock.calls.filter(([sql]: [string]) => /INSERT|UPDATE|DELETE/i.test(String(sql)));
    expect(writes).toHaveLength(0);
  });

  it('reports wouldFire null with the reason when an input is unmeasured', async () => {
    const res = await post({ conditionType: 'chain_tip_stale', thresholdValue: 300 });
    const json = await res.json();

    expect(json.data.measured).toBe(false);
    expect(json.data.wouldFire).toBeNull();
    expect(json.data.reason).toContain('unmeasured');
  });

  it('does not record the timeout-rate sample', async () => {
    const timeoutRate = vi.fn(unmeasuredAll);
    setInputs({ timeoutRate });
    await post({ conditionType: 'round_timeout_rate', thresholdValue: 20 });
    expect(timeoutRate).toHaveBeenCalledWith(50, false);
  });
});
