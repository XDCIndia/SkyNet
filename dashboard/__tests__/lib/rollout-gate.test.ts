/**
 * Unit tests for issue #731 — post-upgrade rollout health gate
 * (canary cohort verification). Pure-function coverage of cohort selection,
 * threshold merging, per-node health verdicts and gate aggregation.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_GATE_THRESHOLDS,
  selectCanaryCohort,
  stableHash,
  mergeThresholds,
  evaluateNodeHealth,
  evaluateGate,
  type NodeHealthSample,
} from '@/lib/rollout-gate';

const NOW = Date.parse('2026-07-27T00:00:00Z');

function healthySample(nodeId: string, overrides: Partial<NodeHealthSample> = {}): NodeHealthSample {
  return {
    nodeId,
    blockHeight: 1000,
    peerCount: 25,
    rpcLatencyMs: 120,
    isSyncing: false,
    clientVersion: 'XDC/v2.6.8-stable/linux-amd64/go1.21.5',
    collectedAtMs: NOW - 60_000,
    ...overrides,
  };
}

describe('stableHash', () => {
  it('is deterministic and order-sensitive', () => {
    expect(stableHash('node-a')).toBe(stableHash('node-a'));
    expect(stableHash('node-a')).not.toBe(stableHash('node-b'));
    expect(stableHash('ab')).not.toBe(stableHash('ba'));
  });

  it('returns an unsigned 32-bit integer', () => {
    const h = stableHash('anything');
    expect(Number.isInteger(h)).toBe(true);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(2 ** 32);
  });
});

describe('selectCanaryCohort', () => {
  const fleet = Array.from({ length: 20 }, (_, i) => `node-${i}`);

  it('returns empty for an empty fleet', () => {
    expect(selectCanaryCohort([])).toEqual([]);
    expect(selectCanaryCohort(undefined as unknown as string[])).toEqual([]);
  });

  it('defaults to 10% of the fleet, minimum 1 node', () => {
    expect(selectCanaryCohort(fleet)).toHaveLength(2);
    expect(selectCanaryCohort(['only-one'])).toEqual(['only-one']);
    expect(selectCanaryCohort(fleet.slice(0, 3))).toHaveLength(1);
  });

  it('is deterministic across calls', () => {
    expect(selectCanaryCohort(fleet, { percent: 25 })).toEqual(
      selectCanaryCohort([...fleet].reverse(), { percent: 25 })
    );
  });

  it('returns a subset of the fleet', () => {
    const cohort = selectCanaryCohort(fleet, { percent: 25 });
    for (const id of cohort) expect(fleet).toContain(id);
  });

  it('honours an exact size and clamps it to the fleet', () => {
    expect(selectCanaryCohort(fleet, { size: 5 })).toHaveLength(5);
    expect(selectCanaryCohort(fleet, { size: 999 })).toHaveLength(20);
  });

  it('never returns fewer than 1 node for a non-empty fleet', () => {
    expect(selectCanaryCohort(fleet, { size: 0 })).toHaveLength(1);
    expect(selectCanaryCohort(fleet, { percent: 0 })).toHaveLength(1);
  });
});

describe('mergeThresholds', () => {
  it('returns defaults for null/garbage input', () => {
    expect(mergeThresholds(null)).toEqual(DEFAULT_GATE_THRESHOLDS);
    expect(mergeThresholds(undefined)).toEqual(DEFAULT_GATE_THRESHOLDS);
    expect(mergeThresholds('nope' as any)).toEqual(DEFAULT_GATE_THRESHOLDS);
  });

  it('applies sane overrides', () => {
    const t = mergeThresholds({ maxBlockLag: 5, minHealthyPercent: 80, requireTargetVersion: false });
    expect(t.maxBlockLag).toBe(5);
    expect(t.minHealthyPercent).toBe(80);
    expect(t.requireTargetVersion).toBe(false);
    expect(t.minPeerCount).toBe(DEFAULT_GATE_THRESHOLDS.minPeerCount);
  });

  it('rejects hostile overrides that would weaken the gate', () => {
    const t = mergeThresholds({
      maxBlockLag: -1,
      minPeerCount: NaN,
      maxRpcLatencyMs: Infinity,
      minHealthyPercent: 0,
      windowMinutes: -10,
    });
    expect(t).toEqual(DEFAULT_GATE_THRESHOLDS);
  });

  it('floors fractional numeric thresholds', () => {
    expect(mergeThresholds({ maxBlockLag: 7.9 }).maxBlockLag).toBe(7);
  });
});

describe('evaluateNodeHealth', () => {
  it('passes a fully healthy node', () => {
    const v = evaluateNodeHealth(healthySample('n1'), DEFAULT_GATE_THRESHOLDS, 1000, 'v2.6.8', NOW);
    expect(v.healthy).toBe(true);
    expect(v.reasons).toEqual([]);
  });

  it('fails closed on missing metrics', () => {
    const v = evaluateNodeHealth(
      healthySample('n1', {
        collectedAtMs: null,
        blockHeight: null,
        peerCount: null,
        rpcLatencyMs: null,
        clientVersion: null,
      }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(v.healthy).toBe(false);
    expect(v.reasons).toContain('no metrics reported');
    expect(v.reasons).toContain('block height unknown');
    expect(v.reasons).toContain('peer count unknown');
    expect(v.reasons).toContain('target version v2.6.8 not reached');
  });

  it('fails on stale metrics outside the window', () => {
    const v = evaluateNodeHealth(
      healthySample('n1', { collectedAtMs: NOW - 30 * 60_000 }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(v.healthy).toBe(false);
    expect(v.reasons.some((r) => r.includes('stale'))).toBe(true);
  });

  it('fails a node that is still syncing', () => {
    const v = evaluateNodeHealth(
      healthySample('n1', { isSyncing: true }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(v.healthy).toBe(false);
    expect(v.reasons).toContain('node still syncing');
  });

  it('fails a node lagging the reference tip beyond maxBlockLag', () => {
    const within = evaluateNodeHealth(
      healthySample('n1', { blockHeight: 990 }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(within.healthy).toBe(true);

    const behind = evaluateNodeHealth(
      healthySample('n1', { blockHeight: 900 }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(behind.healthy).toBe(false);
    expect(behind.reasons.some((r) => r.includes('block lag 100'))).toBe(true);
  });

  it('fails on low peer count and high rpc latency', () => {
    const v = evaluateNodeHealth(
      healthySample('n1', { peerCount: 1, rpcLatencyMs: 9000 }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      'v2.6.8',
      NOW
    );
    expect(v.healthy).toBe(false);
    expect(v.reasons.some((r) => r.includes('peer count 1'))).toBe(true);
    expect(v.reasons.some((r) => r.includes('rpc latency 9000ms'))).toBe(true);
  });

  it('requires the plan target version unless disabled', () => {
    const old = healthySample('n1', { clientVersion: 'XDC/v2.4.0/linux-amd64/go1.20.1' });

    const strict = evaluateNodeHealth(old, DEFAULT_GATE_THRESHOLDS, 1000, 'v2.6.8', NOW);
    expect(strict.healthy).toBe(false);
    expect(strict.reasons).toContain('target version v2.6.8 not reached');

    const relaxed = evaluateNodeHealth(
      old,
      { ...DEFAULT_GATE_THRESHOLDS, requireTargetVersion: false },
      1000,
      'v2.6.8',
      NOW
    );
    expect(relaxed.healthy).toBe(true);
  });

  it('skips the version check when the plan has no target version', () => {
    const v = evaluateNodeHealth(
      healthySample('n1', { clientVersion: null }),
      DEFAULT_GATE_THRESHOLDS,
      1000,
      null,
      NOW
    );
    expect(v.healthy).toBe(true);
  });
});

describe('evaluateGate', () => {
  it('halts on an empty cohort', () => {
    const v = evaluateGate([], DEFAULT_GATE_THRESHOLDS, 'v2.6.8', NOW);
    expect(v.status).toBe('halted');
    expect(v.total).toBe(0);
    expect(v.healthyPercent).toBe(0);
    expect(v.referenceTip).toBeNull();
  });

  it('halts when the cohort has nodes but zero metric samples', () => {
    const silent = healthySample('n1', {
      collectedAtMs: null,
      blockHeight: null,
      peerCount: null,
      clientVersion: null,
    });
    const v = evaluateGate([silent], DEFAULT_GATE_THRESHOLDS, 'v2.6.8', NOW);
    expect(v.status).toBe('halted');
    expect(v.total).toBe(1);
    expect(v.healthyPercent).toBe(0);
  });

  it('passes when the whole cohort is healthy', () => {
    const v = evaluateGate(
      [healthySample('n1'), healthySample('n2'), healthySample('n3')],
      DEFAULT_GATE_THRESHOLDS,
      'v2.6.8',
      NOW
    );
    expect(v.status).toBe('passed');
    expect(v.healthyPercent).toBe(100);
    expect(v.referenceTip).toBe(1000);
  });

  it('fails when any node is unhealthy at the default 100% bar', () => {
    const v = evaluateGate(
      [healthySample('n1'), healthySample('n2', { isSyncing: true })],
      DEFAULT_GATE_THRESHOLDS,
      'v2.6.8',
      NOW
    );
    expect(v.status).toBe('failed');
    expect(v.healthy).toBe(1);
    expect(v.healthyPercent).toBe(50);
  });

  it('passes at a lowered minHealthyPercent when enough nodes are healthy', () => {
    const v = evaluateGate(
      [healthySample('n1'), healthySample('n2'), healthySample('n3'), healthySample('n4', { peerCount: 0 })],
      { ...DEFAULT_GATE_THRESHOLDS, minHealthyPercent: 75 },
      'v2.6.8',
      NOW
    );
    expect(v.status).toBe('passed');
    expect(v.healthyPercent).toBe(75);
  });

  it('uses the cohort tip as the lag reference, not an absolute height', () => {
    // All nodes near height 500 — the gate must not demand height 1000.
    const v = evaluateGate(
      [healthySample('n1', { blockHeight: 500 }), healthySample('n2', { blockHeight: 490 })],
      DEFAULT_GATE_THRESHOLDS,
      'v2.6.8',
      NOW
    );
    expect(v.referenceTip).toBe(500);
    expect(v.status).toBe('passed');
  });
});
