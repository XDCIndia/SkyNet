/**
 * #1149 clock_skew rule through the real engine loop, and the one-shot alert
 * path (#1158 / #1159) that shares its fingerprint, silence and delivery code.
 * DB is mocked; no RPC.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';

const { mockDeliverAlert } = vi.hoisted(() => ({
  mockDeliverAlert: vi.fn().mockResolvedValue({ success: true, channelsAttempted: 1, channelsSucceeded: 1 }),
}));

vi.mock('@/lib/websocket', () => ({ broadcastAlert: vi.fn() }));
vi.mock('@/lib/alert-delivery', () => ({ deliverAlert: mockDeliverAlert }));
vi.mock('@/lib/alert-resolution-notify', () => ({ notifyResolvedAlerts: vi.fn() }));

import { runAlertEngine, computeFingerprint, fireOneShotAlert } from '@/lib/alert-engine';

const RULE_ID = '44444444-4444-4444-4444-444444444444';
const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

const ruleRow = (overrides: Record<string, unknown> = {}) => ({
  id: RULE_ID,
  name: 'Clock skew',
  node_id: null,
  condition_type: 'clock_skew',
  threshold_value: 2000,
  duration_minutes: 5,
  severity: 'warning',
  cooldown_minutes: 30,
  restore_threshold_value: null,
  min_breach_minutes: 0,
  expression: null,
  group_by: [],
  for_duration_minutes: 0,
  ...overrides,
});

function installMock(medians: Array<{ node_id: string; node_name: string; median_ms: number; samples: number }>, activeAlert = false) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) return { rows: [ruleRow()] };
    if (sql.includes('percentile_cont')) return { rows: medians };
    if (sql.includes('SELECT id FROM skynet.alerts')) return { rows: activeAlert ? [{ id: 1 }] : [] };
    if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 77 }] };
    return { rows: [] };
  });
}

const insertCalls = () =>
  mockQuery.mock.calls.filter(([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts'));

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('engine: clock_skew (#1149)', () => {
  it('fires above the threshold with a per-node fingerprint and delivers', async () => {
    installMock([{ node_id: NODE_ID, node_name: 'n1', median_ms: 4200, samples: 6 }]);
    const summary = await runAlertEngine();
    expect(summary.totalNewAlerts).toBe(1);
    const inserts = insertCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toContain(computeFingerprint(RULE_ID, 'clock_skew', NODE_ID));
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('does not fire inside the threshold', async () => {
    installMock([{ node_id: NODE_ID, node_name: 'n1', median_ms: -340, samples: 6 }]);
    expect((await runAlertEngine()).totalNewAlerts).toBe(0);
    expect(insertCalls()).toHaveLength(0);
  });

  it('does not fire without measurements (no samples, too few samples)', async () => {
    installMock([]);
    expect((await runAlertEngine()).totalNewAlerts).toBe(0);
    installMock([{ node_id: NODE_ID, node_name: 'n1', median_ms: 99_000, samples: 2 }]);
    expect((await runAlertEngine()).totalNewAlerts).toBe(0);
    expect(insertCalls()).toHaveLength(0);
  });

  it('does not insert a duplicate while the alert is active', async () => {
    installMock([{ node_id: NODE_ID, node_name: 'n1', median_ms: 4200, samples: 6 }], true);
    expect((await runAlertEngine()).totalNewAlerts).toBe(0);
    expect(insertCalls()).toHaveLength(0);
  });
});

describe('engine: clock_skew hysteresis (#1149)', () => {
  const state = {
    fingerprint: computeFingerprint(RULE_ID, 'clock_skew', NODE_ID), rule_id: RULE_ID, condition_type: 'clock_skew',
    node_key: NODE_ID, state: 'firing', first_breached_at: new Date().toISOString(), state_changed_at: new Date().toISOString(),
    last_value: 3000, flap_count: 0, flap_window_started_at: null, suppressed_until: null,
  };
  function install(medianMs: number) {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) return { rows: [ruleRow({ restore_threshold_value: 1000 })] };
      if (sql.includes('FROM skynet.alert_condition_states')) return { rows: [state] };
      if (sql.includes('percentile_cont')) {
        // the main pass sees nothing breaching (median under 2000); the recovery pass reads the same median
        return { rows: [{ node_id: NODE_ID, node_name: 'n1', median_ms: medianMs, samples: 6 }] };
      }
      return { rows: [] };
    });
  }
  // fingerprints kept active by the engine (2nd param of the resolve UPDATE)
  const kept = () => {
    const c = mockQuery.mock.calls.find(([sql]: [string]) => typeof sql === 'string' && sql.includes("SET status = 'resolved'"));
    return (c?.[1]?.[1] ?? []) as string[];
  };

  it('holds a firing alert while the offset is inside the dead band', async () => {
    install(1500);
    await runAlertEngine();
    expect(kept()).toContain(state.fingerprint);
  });
  it('resolves once the offset is below the restore threshold', async () => {
    install(400);
    await runAlertEngine();
    expect(kept()).not.toContain(state.fingerprint);
  });
});

describe('fireOneShotAlert (#1158 / #1159)', () => {
  const input = {
    conditionType: 'upgrade_countdown' as const,
    name: 'Hard fork in 24h',
    severity: 'warning' as const,
    fingerprintKey: '50:1:24',
    nodeName: 'XDC Mainnet: Amsterdam',
    message: 'soon',
  };

  it('inserts once, with a non-uuid rule id mapped to NULL, and delivers', async () => {
    installMock([]);
    expect(await fireOneShotAlert(input)).toBe(77);
    const ins = insertCalls();
    expect(ins).toHaveLength(1);
    expect(ins[0]![1][0]).toBeNull(); // rule_id
    expect(ins[0]![1]).toContain('upgrade_countdown:event:upgrade_countdown:50:1:24');
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('returns null and delivers nothing when deduped by an active alert', async () => {
    installMock([], true);
    expect(await fireOneShotAlert(input)).toBeNull();
    expect(insertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
  });
});
