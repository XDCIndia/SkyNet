import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateCondition,
  computeFingerprint,
  isInCooldown,
  buildBootstrapRules,
  runAlertEngine,
  startAlertEngine,
  stopAlertEngine,
  MetricSample,
} from '@/lib/alert-engine';
import { mockQuery } from '@/lib/test-utils';

// Delivery stage + WS broadcast are mocked — the engine tests assert the
// evaluator calls them exactly once per firing, not their internals.
const { mockBroadcastAlert, mockDeliverAlert } = vi.hoisted(() => ({
  mockBroadcastAlert: vi.fn(),
  mockDeliverAlert: vi.fn().mockResolvedValue({
    success: true,
    channelsAttempted: 1,
    channelsSucceeded: 1,
  }),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastAlert: mockBroadcastAlert,
}));

vi.mock('@/lib/alert-delivery', () => ({
  deliverAlert: mockDeliverAlert,
}));

const baseSample: MetricSample = {
  nodeId: 'node-1',
  nodeName: 'node-one',
  blockHeight: 100,
  peerCount: 10,
  cpuPercent: 20,
  memoryPercent: 30,
  diskPercent: 40,
  lastHeartbeat: new Date(),
  fleetMaxHeight: 100,
};

describe('alert-engine: evaluateCondition (rule evaluation)', () => {
  it('triggers node_offline when heartbeat age exceeds threshold', () => {
    const now = new Date('2026-01-01T00:10:00Z');
    const sample = { ...baseSample, lastHeartbeat: new Date('2026-01-01T00:03:00Z') };
    const r = evaluateCondition('node_offline', 5, sample, now);
    expect(r.triggered).toBe(true);
    expect(r.value).toBeCloseTo(7);
  });

  it('does not trigger node_offline within threshold', () => {
    const now = new Date('2026-01-01T00:10:00Z');
    const sample = { ...baseSample, lastHeartbeat: new Date('2026-01-01T00:06:00Z') };
    expect(evaluateCondition('node_offline', 5, sample, now).triggered).toBe(false);
  });

  it('treats a missing heartbeat as offline', () => {
    const r = evaluateCondition('node_offline', 5, { ...baseSample, lastHeartbeat: null });
    expect(r.triggered).toBe(true);
  });

  it('triggers peer_count below threshold', () => {
    expect(evaluateCondition('peer_count', 2, { ...baseSample, peerCount: 1 }).triggered).toBe(true);
    expect(evaluateCondition('peer_count', 2, { ...baseSample, peerCount: 2 }).triggered).toBe(false);
  });

  it('triggers disk/cpu/memory above threshold', () => {
    expect(evaluateCondition('disk_usage', 85, { ...baseSample, diskPercent: 90 }).triggered).toBe(true);
    expect(evaluateCondition('disk_usage', 85, { ...baseSample, diskPercent: 85 }).triggered).toBe(false);
    expect(evaluateCondition('cpu_usage', 95, { ...baseSample, cpuPercent: 99 }).triggered).toBe(true);
    expect(evaluateCondition('memory_usage', 90, { ...baseSample, memoryPercent: 10 }).triggered).toBe(false);
  });

  it('triggers sync_behind from fleet max height', () => {
    const behind = { ...baseSample, blockHeight: 90, fleetMaxHeight: 150 };
    expect(evaluateCondition('sync_behind', 50, behind).triggered).toBe(true);
    expect(evaluateCondition('sync_behind', 100, behind).triggered).toBe(false);
    // missing data never triggers
    expect(evaluateCondition('sync_behind', 50, { ...baseSample, fleetMaxHeight: null }).triggered).toBe(false);
  });

  it('ignores set-based conditions handled in SQL', () => {
    expect(evaluateCondition('sync_stall', 10, baseSample).triggered).toBe(false);
    expect(evaluateCondition('block_divergence', 1, baseSample).triggered).toBe(false);
  });
});

describe('alert-engine: fingerprint + cooldown', () => {
  it('computes a stable fingerprint per (rule, condition, node)', () => {
    expect(computeFingerprint('rule-1', 'peer_count', 'node-1')).toBe('rule-1:peer_count:node-1');
    expect(computeFingerprint('rule-1', 'peer_count', 'node-1')).toBe(
      computeFingerprint('rule-1', 'peer_count', 'node-1')
    );
    // different node / rule / condition => different fingerprint
    expect(computeFingerprint('rule-1', 'peer_count', 'node-2')).not.toBe(
      computeFingerprint('rule-1', 'peer_count', 'node-1')
    );
    expect(computeFingerprint('rule-2', 'peer_count', 'node-1')).not.toBe(
      computeFingerprint('rule-1', 'peer_count', 'node-1')
    );
    expect(computeFingerprint('rule-1', 'disk_usage', 'node-1')).not.toBe(
      computeFingerprint('rule-1', 'peer_count', 'node-1')
    );
  });

  it('isInCooldown respects the cooldown window', () => {
    const now = new Date('2026-01-01T01:00:00Z');
    expect(isInCooldown(null, 30, now)).toBe(false);
    expect(isInCooldown(new Date('2026-01-01T00:45:00Z'), 30, now)).toBe(true);
    expect(isInCooldown(new Date('2026-01-01T00:20:00Z'), 30, now)).toBe(false);
    // invalid dates never block
    expect(isInCooldown('not-a-date', 30, now)).toBe(false);
  });
});

describe('alert-engine: bootstrap rules (env fallback, bootstrap-only)', () => {
  beforeEach(() => {
    delete process.env.ALERT_SYNC_STALL_MINUTES;
    delete process.env.ALERT_PEER_DROP_THRESHOLD;
    delete process.env.ALERT_OFFLINE_MINUTES;
    delete process.env.ALERT_COOLDOWN_MINUTES;
  });

  it('uses env-var defaults matching the deleted legacy engine', () => {
    const rules = buildBootstrapRules();
    const byType = (t: string) => rules.find(r => r.conditionType === t)!;
    expect(byType('node_offline').thresholdValue).toBe(5);
    expect(byType('sync_stall').thresholdValue).toBe(10);
    expect(byType('peer_count').thresholdValue).toBe(2);
    expect(byType('node_offline').severity).toBe('critical');
    expect(rules.every(r => r.cooldownMinutes === 30)).toBe(true);
  });

  it('honors env overrides', () => {
    process.env.ALERT_SYNC_STALL_MINUTES = '20';
    process.env.ALERT_PEER_DROP_THRESHOLD = '5';
    process.env.ALERT_COOLDOWN_MINUTES = '60';
    const rules = buildBootstrapRules();
    const byType = (t: string) => rules.find(r => r.conditionType === t)!;
    expect(byType('sync_stall').thresholdValue).toBe(20);
    expect(byType('peer_count').thresholdValue).toBe(5);
    expect(rules.every(r => r.cooldownMinutes === 60)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// Engine loop: dedup regression (#452) — one alert row + one
// notification per (rule, node) firing.
// ─────────────────────────────────────────────────────────────

const PEER_RULE = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Peer drop',
  node_id: null,
  condition_type: 'peer_count',
  threshold_value: 2,
  duration_minutes: 5,
  severity: 'warning',
  cooldown_minutes: 30,
};

const FRESH_SAMPLE_ROW = {
  node_id: '22222222-2222-2222-2222-222222222222',
  node_name: 'node-one',
  last_heartbeat: new Date(),
  block_height: 100,
  peer_count: 0, // breaching (< 2)
  cpu_percent: 10,
  memory_percent: 10,
  disk_percent: 10,
  last_metric_at: new Date(),
  fleet_max_height: 100,
};

function mockDbForPeerRule(opts: { activeAlertExists: boolean; insertReturnsId: boolean }) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
      return { rows: [PEER_RULE] };
    }
    if (sql.includes('WITH latest AS')) {
      return { rows: [FRESH_SAMPLE_ROW] };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      // dedup/cooldown check
      return { rows: opts.activeAlertExists ? [{ id: 42 }] : [] };
    }
    if (sql.includes('INSERT INTO skynet.alerts')) {
      return { rows: opts.insertReturnsId ? [{ id: 42 }] : [] };
    }
    if (sql.includes('UPDATE skynet.alerts')) {
      return { rows: [] }; // resolveRecovered
    }
    if (sql.includes('UPDATE skynet.alert_rules')) {
      return { rows: [] }; // last_triggered_at
    }
    return { rows: [] };
  });
}

describe('alert-engine: run loop dedup (#452 regression)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockBroadcastAlert.mockClear();
    mockDeliverAlert.mockClear();
  });

  it('fires exactly one alert + one delivery for a breaching node', async () => {
    mockDbForPeerRule({ activeAlertExists: false, insertReturnsId: true });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    const inserts = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(inserts).toHaveLength(1);
    // fingerprint passed to the insert
    expect(inserts[0][1]).toContain(
      '11111111-1111-1111-1111-111111111111:peer_count:22222222-2222-2222-2222-222222222222'
    );
    expect(mockBroadcastAlert).toHaveBeenCalledTimes(1);
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('suppresses duplicate firing while an active alert exists (no duplicate page)', async () => {
    mockDbForPeerRule({ activeAlertExists: true, insertReturnsId: true });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(summary.results[0]!.skipped).toBe(1);
    const inserts = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(inserts).toHaveLength(0);
    expect(mockBroadcastAlert).not.toHaveBeenCalled();
    expect(mockDeliverAlert).not.toHaveBeenCalled();
  });

  it('treats a lost insert race (ON CONFLICT DO NOTHING) as suppressed', async () => {
    mockDbForPeerRule({ activeAlertExists: false, insertReturnsId: false });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
  });

  it('falls back to env bootstrap rules when alert_rules is empty', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules')) return { rows: [] };
      if (sql.includes('WITH latest AS')) return { rows: [FRESH_SAMPLE_ROW] };
      if (sql.includes('SELECT id FROM skynet.alerts')) return { rows: [{ id: 1 }] };
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 1 }] };
      return { rows: [] };
    });

    const summary = await runAlertEngine();
    // bootstrap rules were evaluated (node_offline, sync_stall, peer_count, block_divergence)
    expect(summary.rulesEvaluated).toBeGreaterThanOrEqual(3);
  });

  it('falls back to last_seen when last_heartbeat column is missing (#353)', async () => {
    let firstAttempt = true;
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules')) return { rows: [PEER_RULE] };
      if (sql.includes('WITH latest AS')) {
        if (firstAttempt && sql.includes('n.last_heartbeat')) {
          firstAttempt = false;
          throw new Error('column n.last_heartbeat does not exist');
        }
        if (!firstAttempt && sql.includes('n.last_seen')) {
          return { rows: [{ ...FRESH_SAMPLE_ROW, last_heartbeat: FRESH_SAMPLE_ROW.last_heartbeat }] };
        }
        return { rows: [FRESH_SAMPLE_ROW] };
      }
      if (sql.includes('SELECT id FROM skynet.alerts')) return { rows: [] };
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 42 }] };
      return { rows: [] };
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    expect(firstAttempt).toBe(false);
    const latestQueries = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('WITH latest AS')
    );
    expect(latestQueries).toHaveLength(2);
    expect((latestQueries[0] as [string])[0]).toContain('n.last_heartbeat');
    expect((latestQueries[1] as [string])[0]).toContain('n.last_seen');
  });
});

describe('alert-engine: reorg_depth rule (#1144)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockDeliverAlert.mockClear();
  });

  it('fires one fleet-scoped alert for a reorg deeper than the threshold', async () => {
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
        return {
          rows: [{ ...PEER_RULE, condition_type: 'reorg_depth', threshold_value: 3 }],
        };
      }
      if (sql.includes('FROM skynet.chain_reorg_events')) {
        expect(params).toEqual([3]);
        return { rows: [{ id: 7, chain_id: 50, depth: 5, fork_block: 91234567 }] };
      }
      if (sql.includes('SELECT id FROM skynet.alerts')) return { rows: [] };
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 9 }] };
      return { rows: [] };
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    const insert = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    )!;
    expect(insert[1]).toContain('11111111-1111-1111-1111-111111111111:reorg_depth:reorg:7');
  });

  it('matches nothing when the reorg table is missing', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
        return { rows: [{ ...PEER_RULE, condition_type: 'reorg_depth', threshold_value: 0 }] };
      }
      if (sql.includes('FROM skynet.chain_reorg_events')) {
        throw new Error('relation "skynet.chain_reorg_events" does not exist');
      }
      return { rows: [] };
    });
    const summary = await runAlertEngine();
    expect(summary.totalNewAlerts).toBe(0);
  });
});

describe('alert-engine: scheduler re-entrancy guard (#449)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  afterEach(() => {
    stopAlertEngine();
    vi.useRealTimers();
  });

  it('skips ticks while a previous run is still in flight (hung DB)', async () => {
    vi.useFakeTimers();
    // A query that never resolves simulates a hung database.
    let releaseHungQuery!: () => void;
    mockQuery.mockImplementation(
      () => new Promise<any>(resolve => { releaseHungQuery = () => resolve({ rows: [] }); })
    );

    startAlertEngine(60_000); // initial run starts immediately, first query pending
    expect(mockQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(180_000); // 3 interval ticks — all skipped
    expect(mockQuery).toHaveBeenCalledTimes(1);

    // Unstick the run so the in-flight guard resets for later tests.
    mockQuery.mockResolvedValue({ rows: [] });
    releaseHungQuery();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('resumes ticking after the in-flight run finishes', async () => {
    vi.useFakeTimers();
    mockQuery.mockResolvedValue({ rows: [] });

    startAlertEngine(60_000);
    await vi.advanceTimersByTimeAsync(0); // let the initial run finish
    const callsAfterFirstRun = mockQuery.mock.calls.length;
    expect(callsAfterFirstRun).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(60_000); // next tick must run again
    expect(mockQuery.mock.calls.length).toBeGreaterThan(callsAfterFirstRun);
  });
});

// ─────────────────────────────────────────────────────────────
// Legacy alert-trigger column regression (#360)
// ─────────────────────────────────────────────────────────────

describe('alert-engine: legacy column/schema regression (#360)', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../lib/alert-engine.ts'),
    'utf-8',
  );

  it('does not reference columns removed from the node metrics schema', () => {
    const invalidColumns = ['block_number', 'highest_block', 'recorded_at', 'deleted_at'];
    for (const column of invalidColumns) {
      const pattern = new RegExp(`\\b${column}\\b`);
      expect(source, `found invalid column reference: ${column}`).not.toMatch(pattern);
    }
  });

  it('uses schema-qualified table references', () => {
    // #1097: node_metrics SQL moved to lib/db/queries/node-metrics-internal.ts
    expect(fs.readFileSync(path.resolve(__dirname, '../../lib/db/queries/node-metrics-internal.ts'), 'utf-8')).toContain('FROM skynet.node_metrics');
    expect(source).toContain('FROM skynet.alert_rules');
    expect(source).toContain('FROM skynet.alerts');
  });
});
