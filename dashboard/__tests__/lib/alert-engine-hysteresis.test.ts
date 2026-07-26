/**
 * Issue #668 — alert flapping detection and hysteresis.
 *
 * Covers the pure helpers (evaluateRestore dead-band, recordFlapTransition
 * sliding window, getFlapConfig env tuning) and the engine-level behavior:
 * minimum time-in-state (pending), hysteresis on recovery, and flap
 * suppression until the condition is stable.
 *
 * The engine uses the `query` helper from @/lib/db, intercepted by the
 * vi.mock('@/lib/db', …) in lib/test-utils — queries are served by
 * mockQuery, routed by SQL text so tests are independent of query ordering.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  evaluateRestore,
  recordFlapTransition,
  getFlapConfig,
  runAlertEngine,
  computeFingerprint,
  MetricSample,
} from '@/lib/alert-engine';
import { mockQuery } from '@/lib/test-utils';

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

// ---------------------------------------------------------------------------
// evaluateRestore — hysteresis dead band
// ---------------------------------------------------------------------------

describe('#668 evaluateRestore (hysteresis dead band)', () => {
  it('greater-than conditions recover only at/below the restore threshold', () => {
    // alert at > 90, restore at <= 85: 88 sits in the dead band
    expect(evaluateRestore('disk_usage', 85, { ...baseSample, diskPercent: 88 })).toBe(false);
    expect(evaluateRestore('disk_usage', 85, { ...baseSample, diskPercent: 91 })).toBe(false);
    expect(evaluateRestore('disk_usage', 85, { ...baseSample, diskPercent: 85 })).toBe(true);
    expect(evaluateRestore('cpu_usage', 80, { ...baseSample, cpuPercent: 81 })).toBe(false);
    expect(evaluateRestore('memory_usage', 80, { ...baseSample, memoryPercent: 79 })).toBe(true);
  });

  it('less-than conditions recover only at/above the restore threshold', () => {
    // alert at peers < 2, restore at >= 4
    expect(evaluateRestore('peer_count', 4, { ...baseSample, peerCount: 1 })).toBe(false);
    expect(evaluateRestore('peer_count', 4, { ...baseSample, peerCount: 3 })).toBe(false);
    expect(evaluateRestore('peer_count', 4, { ...baseSample, peerCount: 4 })).toBe(true);
  });

  it('node_offline recovers when heartbeat age is within the restore threshold', () => {
    const now = new Date('2026-01-01T00:10:00Z');
    const recent = { ...baseSample, lastHeartbeat: new Date('2026-01-01T00:07:00Z') };
    const stale = { ...baseSample, lastHeartbeat: new Date('2026-01-01T00:03:00Z') };
    expect(evaluateRestore('node_offline', 4, recent, now)).toBe(true);
    expect(evaluateRestore('node_offline', 4, stale, now)).toBe(false);
    // no heartbeat at all = still offline
    expect(evaluateRestore('node_offline', 4, { ...baseSample, lastHeartbeat: null }, now)).toBe(false);
  });

  it('sync_behind recovers at/below the restore lag; missing data counts as recovered', () => {
    const behind = { ...baseSample, blockHeight: 90, fleetMaxHeight: 100 };
    expect(evaluateRestore('sync_behind', 5, behind)).toBe(false);
    expect(evaluateRestore('sync_behind', 10, behind)).toBe(true);
    expect(evaluateRestore('sync_behind', 5, { ...baseSample, fleetMaxHeight: null })).toBe(true);
  });

  it('non-sample conditions have no dead band (recovered immediately)', () => {
    expect(evaluateRestore('sync_stall', 10, baseSample)).toBe(true);
    expect(evaluateRestore('block_divergence', 1, baseSample)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// recordFlapTransition — sliding-window flap detection
// ---------------------------------------------------------------------------

describe('#668 recordFlapTransition (flap detection)', () => {
  const cfg = { windowMinutes: 30, maxTransitions: 4, suppressMinutes: 60 };
  const t0 = new Date('2026-01-01T00:00:00Z');

  it('starts a new window on the first transition', () => {
    const r = recordFlapTransition({ flapCount: 0, flapWindowStartedAt: null }, cfg, t0);
    expect(r.flapCount).toBe(1);
    expect(r.flapWindowStartedAt).toEqual(t0);
    expect(r.suppressedUntil).toBeNull();
  });

  it('increments the counter inside the window', () => {
    const later = new Date(t0.getTime() + 10 * 60_000);
    const r = recordFlapTransition({ flapCount: 2, flapWindowStartedAt: t0 }, cfg, later);
    expect(r.flapCount).toBe(3);
    expect(r.flapWindowStartedAt).toEqual(t0);
    expect(r.suppressedUntil).toBeNull();
  });

  it('suppresses when transitions reach the maximum, and resets the counter', () => {
    const later = new Date(t0.getTime() + 10 * 60_000);
    const r = recordFlapTransition({ flapCount: 3, flapWindowStartedAt: t0 }, cfg, later);
    expect(r.suppressedUntil).toEqual(new Date(later.getTime() + 60 * 60_000));
    expect(r.flapCount).toBe(0);
    expect(r.flapWindowStartedAt).toBeNull();
  });

  it('resets the window after it expires', () => {
    const muchLater = new Date(t0.getTime() + 45 * 60_000);
    const r = recordFlapTransition({ flapCount: 3, flapWindowStartedAt: t0 }, cfg, muchLater);
    expect(r.flapCount).toBe(1);
    expect(r.flapWindowStartedAt).toEqual(muchLater);
    expect(r.suppressedUntil).toBeNull();
  });
});

describe('#668 getFlapConfig', () => {
  beforeEach(() => {
    delete process.env.ALERT_FLAP_WINDOW_MINUTES;
    delete process.env.ALERT_FLAP_MAX_TRANSITIONS;
    delete process.env.ALERT_FLAP_SUPPRESS_MINUTES;
  });

  it('uses sane defaults', () => {
    expect(getFlapConfig()).toEqual({
      windowMinutes: 30,
      maxTransitions: 4,
      suppressMinutes: 60,
    });
  });

  it('honors env overrides', () => {
    process.env.ALERT_FLAP_WINDOW_MINUTES = '10';
    process.env.ALERT_FLAP_MAX_TRANSITIONS = '6';
    process.env.ALERT_FLAP_SUPPRESS_MINUTES = '120';
    expect(getFlapConfig()).toEqual({
      windowMinutes: 10,
      maxTransitions: 6,
      suppressMinutes: 120,
    });
  });
});

// ---------------------------------------------------------------------------
// Engine-level: pending, hysteresis, flap suppression
// ---------------------------------------------------------------------------

const DISK_RULE_ROW = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Disk usage',
  node_id: null,
  condition_type: 'disk_usage',
  threshold_value: 90,
  duration_minutes: 5,
  severity: 'warning',
  cooldown_minutes: 30,
  restore_threshold_value: 85,
  min_breach_minutes: 5,
};

const NODE_ID = '22222222-2222-2222-2222-222222222222';
const FINGERPRINT = computeFingerprint(DISK_RULE_ROW.id, 'disk_usage', NODE_ID);

function sampleRow(diskPercent: number) {
  return {
    node_id: NODE_ID,
    node_name: 'node-one',
    last_heartbeat: new Date(),
    block_height: 100,
    peer_count: 10,
    cpu_percent: 10,
    memory_percent: 10,
    disk_percent: diskPercent,
    last_metric_at: new Date(),
    fleet_max_height: 100,
  };
}

function stateRow(overrides: Record<string, unknown>) {
  return {
    fingerprint: FINGERPRINT,
    rule_id: DISK_RULE_ROW.id,
    condition_type: 'disk_usage',
    node_key: NODE_ID,
    state: 'firing',
    first_breached_at: new Date(Date.now() - 60 * 60_000),
    state_changed_at: new Date(Date.now() - 60 * 60_000),
    last_value: 95,
    flap_count: 0,
    flap_window_started_at: null,
    suppressed_until: null,
    ...overrides,
  };
}

interface MockSpec {
  diskPercent: number;
  stateRows?: any[];
  activeAlertExists?: boolean;
}

function installMock(spec: MockSpec) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
      return { rows: [DISK_RULE_ROW] };
    }
    if (sql.includes('WITH latest AS')) {
      return { rows: [sampleRow(spec.diskPercent)] };
    }
    if (sql.includes('FROM skynet.alert_condition_states')) {
      return { rows: spec.stateRows ?? [] };
    }
    if (sql.includes('INSERT INTO skynet.alert_condition_states')) {
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM skynet.alert_condition_states')) {
      return { rows: [] };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      return { rows: spec.activeAlertExists ? [{ id: 42 }] : [] };
    }
    if (sql.includes('INSERT INTO skynet.alerts')) {
      return { rows: [{ id: 42 }] };
    }
    return { rows: [] };
  });
}

function alertInsertCalls(): any[][] {
  return mockQuery.mock.calls.filter(
    ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
  );
}

function stateSaveCalls(): any[][] {
  return mockQuery.mock.calls.filter(
    ([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.alert_condition_states')
  );
}

function resolveCalls(): any[][] {
  return mockQuery.mock.calls.filter(
    ([sql]: [string]) =>
      typeof sql === 'string' &&
      sql.includes('UPDATE skynet.alerts') &&
      sql.includes("status = 'resolved'") &&
      sql.includes('NOT (fingerprint = ANY')
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  delete process.env.ALERT_FLAP_WINDOW_MINUTES;
  delete process.env.ALERT_FLAP_MAX_TRANSITIONS;
  delete process.env.ALERT_FLAP_SUPPRESS_MINUTES;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#668 minimum time-in-state (min_breach_minutes)', () => {
  it('does not fire on a fresh breach — records pending state instead', async () => {
    installMock({ diskPercent: 95 }); // breaching (> 90)

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
    const saves = stateSaveCalls();
    expect(saves).toHaveLength(1);
    expect(saves[0]![1]).toContain('pending');
    expect(saves[0]![1]).toContain(FINGERPRINT);
  });

  it('fires once the breach has held longer than min_breach_minutes', async () => {
    installMock({
      diskPercent: 95,
      stateRows: [stateRow({
        state: 'pending',
        first_breached_at: new Date(Date.now() - 10 * 60_000), // 10 min > 5 min
        state_changed_at: new Date(Date.now() - 10 * 60_000),
      })],
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    expect(alertInsertCalls()).toHaveLength(1);
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
    const saves = stateSaveCalls();
    expect(saves.some(([, params]) => params.includes('firing'))).toBe(true);
  });

  it('clears a pending breach that recovered before firing (no flap counted)', async () => {
    installMock({
      diskPercent: 50, // healthy — not breaching
      stateRows: [stateRow({ state: 'pending' })],
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    const saves = stateSaveCalls();
    expect(saves).toHaveLength(1);
    expect(saves[0]![1]).toContain('ok');
    // flap counter untouched (param index 8 = flap_count)
    expect(saves[0]![1]![8]).toBe(0);
  });
});

describe('#668 hysteresis (restore_threshold_value)', () => {
  it('keeps a firing alert active while the value sits in the dead band', async () => {
    installMock({
      diskPercent: 88, // below alert threshold 90, above restore 85
      stateRows: [stateRow({ state: 'firing' })],
    });

    const summary = await runAlertEngine();

    // not resolved: fingerprint stays in the still-active set
    expect(resolveCalls()).toHaveLength(1);
    expect(resolveCalls()[0]![1][1]).toContain(FINGERPRINT);
    // no recovery state transition recorded
    expect(stateSaveCalls().some(([, params]) => params.includes('ok'))).toBe(false);
    expect(summary.resolved).toBe(0);
  });

  it('resolves a firing alert once the value crosses the restore threshold', async () => {
    installMock({
      diskPercent: 80, // below restore 85 → recovered
      stateRows: [stateRow({ state: 'firing' })],
    });

    await runAlertEngine();

    // resolved: fingerprint is NOT in the kept-active set
    expect(resolveCalls()).toHaveLength(1);
    expect(resolveCalls()[0]![1][1]).not.toContain(FINGERPRINT);
    // firing -> ok transition recorded with flap count incremented
    const okSaves = stateSaveCalls().filter(([, params]) => params.includes('ok'));
    expect(okSaves).toHaveLength(1);
    expect(okSaves[0]![1]![8]).toBe(1); // flap_count
  });
});

describe('#668 flap suppression', () => {
  it('suppresses a condition whose transitions hit the flap maximum', async () => {
    installMock({
      diskPercent: 95, // breaching
      stateRows: [stateRow({
        state: 'pending',
        first_breached_at: new Date(Date.now() - 10 * 60_000), // held past min_breach
        state_changed_at: new Date(Date.now() - 10 * 60_000),
        flap_count: 3, // next transition is the 4th — hits the default max
        flap_window_started_at: new Date(Date.now() - 5 * 60_000),
      })],
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
    const saves = stateSaveCalls();
    expect(saves).toHaveLength(1);
    const params = saves[0]![1] as any[];
    expect(params[4]).toBe('ok'); // settled to ok
    expect(params[10]).toBeInstanceOf(Date); // suppressed_until set
    expect((params[10] as Date).getTime()).toBeGreaterThan(Date.now());
  });

  it('stays quiet while suppressed even though the condition still breaches', async () => {
    installMock({
      diskPercent: 95,
      stateRows: [stateRow({
        state: 'ok',
        suppressed_until: new Date(Date.now() + 30 * 60_000),
      })],
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
    expect(stateSaveCalls()).toHaveLength(0); // state untouched during suppression
  });

  it('re-enters pending (not suppressed) after the suppression window expires', async () => {
    installMock({
      diskPercent: 95,
      stateRows: [stateRow({
        state: 'ok',
        suppressed_until: new Date(Date.now() - 60_000), // expired
      })],
    });

    // Rule still has min_breach_minutes=5 — a fresh breach goes pending first.
    const summary = await runAlertEngine();
    expect(summary.totalNewAlerts).toBe(0);
    expect(stateSaveCalls()[0]![1]).toContain('pending');
  });
});

describe('#668 graceful degradation without migration 149', () => {
  it('fires immediately when the state table is missing', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
        // rule rows without the new columns (pre-149 schema)
        const { restore_threshold_value, min_breach_minutes, ...legacy } = DISK_RULE_ROW as any;
        return { rows: [{ ...legacy, min_breach_minutes: undefined }] };
      }
      if (sql.includes('WITH latest AS')) return { rows: [sampleRow(95)] };
      if (sql.includes('alert_condition_states')) {
        throw new Error('relation "skynet.alert_condition_states" does not exist');
      }
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 42 }] };
      return { rows: [] };
    });

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    expect(alertInsertCalls()).toHaveLength(1);
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });
});
