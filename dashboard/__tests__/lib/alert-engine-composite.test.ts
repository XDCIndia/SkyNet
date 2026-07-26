/**
 * Issue #640 — composite & multi-condition alert rules (Boolean monitors).
 *
 * Covers the pure expression helpers (validateCompositeExpression,
 * evaluateCompositeExpression, describeCompositeExpression, computeGroupKeys)
 * and the engine-level behavior: per-node composite alerts and group_by
 * per-tag multi-alerts.
 *
 * The engine uses the `query` helper from @/lib/db, intercepted by the
 * vi.mock('@/lib/db', …) in lib/test-utils — queries are served by
 * mockQuery, routed by SQL text so tests are independent of query ordering.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  evaluateCompositeExpression,
  runAlertEngine,
  computeFingerprint,
  MetricSample,
} from '@/lib/alert-engine';
import {
  validateCompositeExpression,
  describeCompositeExpression,
  expressionRequiresMetrics,
  computeGroupKeys,
  CompositeExpression,
} from '@/lib/alert-expressions';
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
// validateCompositeExpression
// ---------------------------------------------------------------------------

describe('#640 validateCompositeExpression', () => {
  it('accepts a simple leaf', () => {
    expect(validateCompositeExpression({ type: 'cpu_usage', threshold: 90 }).valid).toBe(true);
  });

  it('accepts nested AND/OR/NOT trees', () => {
    const expr = {
      op: 'and',
      conditions: [
        { type: 'node_offline', threshold: 5 },
        {
          op: 'or',
          conditions: [
            { type: 'peer_count', threshold: 2 },
            { op: 'not', condition: { type: 'sync_behind', threshold: 100 } },
          ],
        },
      ],
    };
    expect(validateCompositeExpression(expr).valid).toBe(true);
  });

  it('rejects unknown ops', () => {
    const r = validateCompositeExpression({ op: 'xor', conditions: [{ type: 'cpu_usage', threshold: 1 }] });
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/unknown op/);
  });

  it('rejects non-sample-based leaf types', () => {
    const r = validateCompositeExpression({ type: 'sync_stall', threshold: 10 });
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/leaf type/);
  });

  it('rejects empty and/or conditions arrays', () => {
    expect(validateCompositeExpression({ op: 'and', conditions: [] }).valid).toBe(false);
  });

  it('rejects non-finite thresholds', () => {
    expect(validateCompositeExpression({ type: 'cpu_usage', threshold: 'high' }).valid).toBe(false);
  });

  it('rejects non-objects and overly deep trees', () => {
    expect(validateCompositeExpression('cpu > 90').valid).toBe(false);
    let deep: Record<string, unknown> = { type: 'cpu_usage', threshold: 90 };
    for (let i = 0; i < 10; i++) deep = { op: 'not', condition: deep };
    const r = validateCompositeExpression(deep);
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/deeper/);
  });
});

// ---------------------------------------------------------------------------
// evaluateCompositeExpression
// ---------------------------------------------------------------------------

describe('#640 evaluateCompositeExpression', () => {
  it('AND triggers only when every leaf triggers', () => {
    const expr: CompositeExpression = {
      op: 'and',
      conditions: [
        { type: 'cpu_usage', threshold: 90 },
        { type: 'disk_usage', threshold: 85 },
      ],
    };
    const both = { ...baseSample, cpuPercent: 95, diskPercent: 90 };
    const r = evaluateCompositeExpression(expr, both);
    expect(r.triggered).toBe(true);
    expect(r.message).toContain('CPU');
    expect(r.message).toContain('Disk');
    expect(r.message).toContain(' AND ');

    const onlyCpu = { ...baseSample, cpuPercent: 95, diskPercent: 40 };
    expect(evaluateCompositeExpression(expr, onlyCpu).triggered).toBe(false);
  });

  it('OR triggers when any leaf triggers and reports the triggered branch', () => {
    const expr: CompositeExpression = {
      op: 'or',
      conditions: [
        { type: 'cpu_usage', threshold: 90 },
        { type: 'disk_usage', threshold: 85 },
      ],
    };
    const r = evaluateCompositeExpression(expr, { ...baseSample, cpuPercent: 95 });
    expect(r.triggered).toBe(true);
    expect(r.message).toContain('CPU');
    expect(r.message).not.toContain('Disk');
  });

  it('NOT inverts its child', () => {
    const expr: CompositeExpression = {
      op: 'not',
      condition: { type: 'peer_count', threshold: 2 },
    };
    // 10 peers: peer_count < 2 does not trigger → NOT triggers
    const r = evaluateCompositeExpression(expr, baseSample);
    expect(r.triggered).toBe(true);
    expect(r.message).toContain('NOT (');
    // 1 peer: inner triggers → NOT does not
    expect(evaluateCompositeExpression(expr, { ...baseSample, peerCount: 1 }).triggered).toBe(false);
  });

  it('evaluates mixed nested trees against one sample', () => {
    // "offline OR (peers low AND disk high)"
    const expr: CompositeExpression = {
      op: 'or',
      conditions: [
        { type: 'node_offline', threshold: 5 },
        {
          op: 'and',
          conditions: [
            { type: 'peer_count', threshold: 2 },
            { type: 'disk_usage', threshold: 85 },
          ],
        },
      ],
    };
    const now = new Date('2026-01-01T00:10:00Z');
    const offline = { ...baseSample, lastHeartbeat: new Date('2026-01-01T00:00:00Z') };
    expect(evaluateCompositeExpression(expr, offline, now).triggered).toBe(true);
    const lowPeersHighDisk = { ...baseSample, peerCount: 1, diskPercent: 95 };
    expect(evaluateCompositeExpression(expr, lowPeersHighDisk, now).triggered).toBe(true);
    expect(evaluateCompositeExpression(expr, baseSample, now).triggered).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// describe / requiresMetrics / group keys
// ---------------------------------------------------------------------------

describe('#640 expression helpers', () => {
  it('describeCompositeExpression renders a readable one-liner', () => {
    const expr: CompositeExpression = {
      op: 'and',
      conditions: [
        { type: 'node_offline', threshold: 5 },
        { op: 'not', condition: { type: 'peer_count', threshold: 2 } },
      ],
    };
    const s = describeCompositeExpression(expr);
    expect(s).toContain('node_offline');
    expect(s).toContain('AND');
    expect(s).toContain('NOT (');
    expect(s).toContain('peer_count < 2');
  });

  it('expressionRequiresMetrics is false only for pure node_offline trees', () => {
    expect(expressionRequiresMetrics({ type: 'node_offline', threshold: 5 })).toBe(false);
    expect(expressionRequiresMetrics({ type: 'cpu_usage', threshold: 90 })).toBe(true);
    expect(expressionRequiresMetrics({
      op: 'not',
      condition: { type: 'node_offline', threshold: 5 },
    })).toBe(false);
    expect(expressionRequiresMetrics({
      op: 'and',
      conditions: [
        { type: 'node_offline', threshold: 5 },
        { type: 'disk_usage', threshold: 85 },
      ],
    })).toBe(true);
  });

  it('computeGroupKeys joins tag groups and scalar attribute groups', () => {
    const node = {
      tags: ['eu', 'validator'],
      role: 'masternode',
      locationCountry: 'DE',
      network: 'mainnet',
      clientType: 'geth',
    };
    expect(computeGroupKeys(node, ['tag'])).toEqual(['tag:eu', 'tag:validator']);
    expect(computeGroupKeys(node, ['tag', 'role', 'location_country'])).toEqual([
      'tag:eu', 'tag:validator', 'role:masternode', 'country:DE',
    ]);
    // missing attributes join no group
    expect(computeGroupKeys({ tags: [] }, ['tag', 'role'])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Engine-level: composite rules end-to-end (mocked db)
// ---------------------------------------------------------------------------

const RULE_ID = '11111111-1111-1111-1111-111111111111';
const NODE_A = '22222222-2222-2222-2222-22222222222a';
const NODE_B = '22222222-2222-2222-2222-22222222222b';

const COMPOSITE_EXPR = {
  op: 'and',
  conditions: [
    { type: 'cpu_usage', threshold: 90 },
    { type: 'disk_usage', threshold: 85 },
  ],
};

function compositeRuleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RULE_ID,
    name: 'Hot node',
    node_id: null,
    condition_type: 'composite',
    threshold_value: 1,
    duration_minutes: 5,
    severity: 'critical',
    cooldown_minutes: 30,
    restore_threshold_value: null,
    min_breach_minutes: 0,
    expression: COMPOSITE_EXPR, // pg parses JSONB into an object
    group_by: [],
    for_duration_minutes: 0,
    ...overrides,
  };
}

function nodeSampleRow(nodeId: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    node_id: nodeId,
    node_name: name,
    last_heartbeat: new Date(),
    block_height: 100,
    peer_count: 10,
    cpu_percent: 10,
    memory_percent: 10,
    disk_percent: 10,
    last_metric_at: new Date(),
    fleet_max_height: 100,
    tags: [],
    role: 'masternode',
    location_country: 'DE',
    network: 'mainnet',
    client_type: 'geth',
    ...overrides,
  };
}

function installMock(ruleRow: Record<string, unknown>, sampleRows: any[]) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
      return { rows: [ruleRow] };
    }
    if (sql.includes('WITH latest AS')) {
      return { rows: sampleRows };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      return { rows: [] }; // no dedup hit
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

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#640 engine: composite rule (per-node)', () => {
  it('fires one alert for a node breaching every AND leaf', async () => {
    installMock(compositeRuleRow(), [
      nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90 }),
    ]);

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    const inserts = alertInsertCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toContain(computeFingerprint(RULE_ID, 'composite', NODE_A));
    // message carries both triggered branches
    const message = inserts[0]![1]![6] as string;
    expect(message).toContain('CPU');
    expect(message).toContain('Disk');
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('does not fire when only one AND leaf breaches', async () => {
    installMock(compositeRuleRow(), [
      nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 10 }),
    ]);

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
  });

  it('skips nodes with stale metrics when the expression uses metrics', async () => {
    installMock(compositeRuleRow(), [
      nodeSampleRow(NODE_A, 'node-a', {
        cpu_percent: 95,
        disk_percent: 90,
        last_metric_at: new Date(Date.now() - 60 * 60_000), // 1h stale
      }),
    ]);

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
  });

  it('skips a composite rule without an expression', async () => {
    installMock(compositeRuleRow({ expression: null }), [
      nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90 }),
    ]);

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
  });
});

describe('#640 engine: composite rule with group_by (per-tag multi-alerts)', () => {
  it('fires ONE group alert when threshold_value nodes in a tag group breach', async () => {
    installMock(
      compositeRuleRow({ threshold_value: 2, group_by: ['tag'] }),
      [
        nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90, tags: ['eu'] }),
        nodeSampleRow(NODE_B, 'node-b', { cpu_percent: 95, disk_percent: 90, tags: ['eu'] }),
      ]
    );

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(1);
    const inserts = alertInsertCalls();
    expect(inserts).toHaveLength(1);
    const params = inserts[0]![1] as unknown[];
    expect(params).toContain(computeFingerprint(RULE_ID, 'composite', 'group:tag:eu'));
    expect(params[1]).toBeNull(); // group alerts are fleet-scoped (node_id NULL)
    const message = params[6] as string;
    expect(message).toContain('2 node(s) in tag:eu');
    expect(message).toContain('node-a');
    expect(message).toContain('node-b');
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('does not fire a group alert below the member threshold', async () => {
    installMock(
      compositeRuleRow({ threshold_value: 2, group_by: ['tag'] }),
      [
        nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90, tags: ['eu'] }),
        nodeSampleRow(NODE_B, 'node-b', { cpu_percent: 10, disk_percent: 10, tags: ['eu'] }),
      ]
    );

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
  });

  it('fires separate alerts per tag group', async () => {
    installMock(
      compositeRuleRow({ threshold_value: 1, group_by: ['tag'] }),
      [
        nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90, tags: ['eu'] }),
        nodeSampleRow(NODE_B, 'node-b', { cpu_percent: 95, disk_percent: 90, tags: ['us'] }),
      ]
    );

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(2);
    const fingerprints = alertInsertCalls().map(c => (c[1] as unknown[])[7]);
    expect(fingerprints).toContain(computeFingerprint(RULE_ID, 'composite', 'group:tag:eu'));
    expect(fingerprints).toContain(computeFingerprint(RULE_ID, 'composite', 'group:tag:us'));
  });
});

describe('#640 engine: for_duration_minutes (minimum breach duration)', () => {
  it('holds a fresh breach in pending until for_duration elapses', async () => {
    installMock(
      compositeRuleRow({ for_duration_minutes: 10 }),
      [nodeSampleRow(NODE_A, 'node-a', { cpu_percent: 95, disk_percent: 90 })]
    );

    const summary = await runAlertEngine();

    expect(summary.totalNewAlerts).toBe(0);
    expect(alertInsertCalls()).toHaveLength(0);
    // pending state recorded for the fingerprint
    const saves = mockQuery.mock.calls.filter(
      ([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO skynet.alert_condition_states')
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]![1]).toContain('pending');
    expect(saves[0]![1]).toContain(computeFingerprint(RULE_ID, 'composite', NODE_A));
  });
});
