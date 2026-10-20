/**
 * Issues #1140, #1162, #1169: consensus-event alert rules.
 *
 * Pure evaluators run against stub `ConsensusInputs` (no DB, no RPC). The
 * engine tests mock '@/lib/db' (via lib/test-utils) and replace
 * `defaultConsensusInputs` so runAlertEngine({ onlyConsensus: true }) is
 * exercised end to end: fingerprint dedupe, silences, unmeasured skip,
 * hysteresis and the resolved notice.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { measuredValue, unmeasured, type Measured } from '@/lib/measured-contract';
import { mockQuery } from '@/lib/test-utils';

const { mockDeliverAlert, mockDeliverResolution, stub } = vi.hoisted(() => ({
  mockDeliverAlert: vi.fn().mockResolvedValue({ success: true, channelsAttempted: 1, channelsSucceeded: 1 }),
  mockDeliverResolution: vi.fn().mockResolvedValue(undefined),
  stub: { inputs: null as any },
}));

vi.mock('@/lib/websocket', () => ({ broadcastAlert: vi.fn() }));
vi.mock('@/lib/alert-delivery', () => ({
  deliverAlert: mockDeliverAlert,
}));
// Resolved notices go through the generic hook (#1160); it owns the lookup + delivery.
vi.mock('@/lib/alert-resolution-notify', () => ({ notifyResolvedAlerts: mockDeliverResolution }));
vi.mock('@/lib/consensus-alert-inputs', async (orig) => {
  const actual = await orig<typeof import('@/lib/consensus-alert-inputs')>();
  return {
    ...actual,
    // The engine evaluates against whatever the test installs in stub.inputs.
    defaultConsensusInputs: new Proxy({}, { get: (_t, k) => stub.inputs[k as string] }),
  };
});

import {
  analyzeMissedSeals,
  evaluateConsensusRule,
  holdsInDeadBand,
  isConsensusAlertType,
  type ConsensusInputs,
  type SealingRow,
} from '@/lib/consensus-alert-inputs';
import { runAlertEngine, computeFingerprint, buildBootstrapRules } from '@/lib/alert-engine';

// ---------------------------------------------------------------------------
// Stub inputs
// ---------------------------------------------------------------------------

const NOW = new Date('2026-10-20T12:00:00Z');
const ADDR_A = '0x' + 'a'.repeat(40);
const ADDR_B = '0x' + 'b'.repeat(40);

function inputs(overrides: Partial<ConsensusInputs> = {}): ConsensusInputs {
  const nope = (what: string) => async () => unmeasured<any>(`${what} not stubbed`);
  return {
    chainId: 50,
    now: () => NOW,
    penaltyEvents: nope('penalty'),
    timeoutRate: nope('timeout'),
    liveQuorum: nope('quorum'),
    gapBlocks: nope('gaps'),
    chainHead: nope('head'),
    sealingRows: nope('sealing'),
    registeredAddresses: async () => measuredValue(new Set([ADDR_A])),
    ...overrides,
  };
}

const rule = (conditionType: any, thresholdValue: number, durationMinutes = 5) => ({
  conditionType,
  thresholdValue,
  durationMinutes,
});

function fired(r: Measured<{ candidates: any[] }>) {
  if (!r.measured) throw new Error('expected measured: ' + r.reason);
  return r.value.candidates;
}

// ---------------------------------------------------------------------------
// penalty_applied
// ---------------------------------------------------------------------------

describe('#1140 penalty_applied', () => {
  it('fires once per masternode address and epoch', async () => {
    const i = inputs({
      penaltyEvents: async () =>
        measuredValue([
          { address: ADDR_A, epoch: 7, detectedAt: '2026-10-20T11:59:00Z' },
          { address: ADDR_A, epoch: 7, detectedAt: '2026-10-20T11:59:30Z' },
          { address: ADDR_A, epoch: 8, detectedAt: '2026-10-20T11:59:40Z' },
          { address: ADDR_B, epoch: 7, detectedAt: '2026-10-20T11:59:50Z' },
        ]),
    });
    const c = fired(await evaluateConsensusRule(rule('penalty_applied', 1), i));
    expect(c.map((x) => x.fingerprintKey).sort()).toEqual([`${ADDR_A}:7`, `${ADDR_A}:8`, `${ADDR_B}:7`]);
  });

  it('does not fire without new rows, and is unmeasured when the table is missing', async () => {
    expect(fired(await evaluateConsensusRule(rule('penalty_applied', 1), inputs({ penaltyEvents: async () => measuredValue([]) })))).toEqual([]);
    const r = await evaluateConsensusRule(rule('penalty_applied', 1), inputs());
    expect(r.measured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// round_timeout_rate
// ---------------------------------------------------------------------------

const rateOf = (timeoutRate: number) => async () =>
  measuredValue({
    chainId: 50,
    roundsElapsed: 100,
    blocksProduced: Math.round(100 * (1 - timeoutRate)),
    timeoutRate,
    sincePrevMeasuredAt: 'a',
    measuredAt: 'b',
  });

describe('#1140 round_timeout_rate', () => {
  it('fires above the percent threshold, not at or below it', async () => {
    expect(fired(await evaluateConsensusRule(rule('round_timeout_rate', 20), inputs({ timeoutRate: rateOf(0.35) })))).toHaveLength(1);
    expect(fired(await evaluateConsensusRule(rule('round_timeout_rate', 20), inputs({ timeoutRate: rateOf(0.2) })))).toHaveLength(0);
  });

  it('is unmeasured (never 0%) when there is no previous sample', async () => {
    const r = await evaluateConsensusRule(rule('round_timeout_rate', 20), inputs());
    expect(r.measured).toBe(false);
  });

  it('forwards record=false from a dry run', async () => {
    const spy = vi.fn(rateOf(0.5));
    await evaluateConsensusRule(rule('round_timeout_rate', 20), inputs({ timeoutRate: spy }), { record: false });
    expect(spy).toHaveBeenCalledWith(50, false);
  });
});

// ---------------------------------------------------------------------------
// quorum_margin
// ---------------------------------------------------------------------------

const liveWith = (n: number) => async () =>
  measuredValue({ chainId: 50, masternodeCount: n, standby: 0, penalized: 0, penalizedAddresses: [], quorum: 0, blockNumber: 1, epoch: 1, measuredAt: 'x' });

describe('#1140 quorum_margin', () => {
  it('fires when active - quorum falls below the margin and labels the basis', async () => {
    // chain 50 registry quorum is 73
    const c = fired(await evaluateConsensusRule(rule('quorum_margin', 5), inputs({ liveQuorum: liveWith(75) })));
    expect(c).toHaveLength(1);
    expect(c[0].value).toBe(2);
    expect(c[0].message).toContain('active-masternode count');
    expect(c[0].message).toContain('unmeasured');
  });

  it('does not fire with comfortable headroom', async () => {
    expect(fired(await evaluateConsensusRule(rule('quorum_margin', 5), inputs({ liveQuorum: liveWith(100) })))).toHaveLength(0);
  });

  it('is unmeasured when the live count is unavailable or the chain constants are unverified', async () => {
    expect((await evaluateConsensusRule(rule('quorum_margin', 5), inputs())).measured).toBe(false);
    expect((await evaluateConsensusRule(rule('quorum_margin', 5), inputs({ chainId: 51, liveQuorum: liveWith(20) }))).measured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// gap_block_streak
// ---------------------------------------------------------------------------

const gapRows = (blocks: number[], detectedAt = '2026-10-20T11:55:00Z') => async () =>
  measuredValue(blocks.map((blockNumber) => ({ blockNumber, detectedAt })));

describe('#1140 gap_block_streak', () => {
  it('counts consecutive block numbers from the newest gap', async () => {
    const c = fired(await evaluateConsensusRule(rule('gap_block_streak', 3), inputs({ gapBlocks: gapRows([110, 109, 108, 105]) })));
    expect(c).toHaveLength(1);
    expect(c[0].value).toBe(3);
  });

  it('does not fire for a non-consecutive or old streak', async () => {
    expect(fired(await evaluateConsensusRule(rule('gap_block_streak', 3), inputs({ gapBlocks: gapRows([110, 108, 106]) })))).toHaveLength(0);
    expect(fired(await evaluateConsensusRule(rule('gap_block_streak', 3), inputs({ gapBlocks: gapRows([3, 2, 1], '2026-10-19T00:00:00Z') })))).toHaveLength(0);
  });

  it('is unmeasured when gap_blocks never recorded a row', async () => {
    expect((await evaluateConsensusRule(rule('gap_block_streak', 3), inputs())).measured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// chain_tip_stale
// ---------------------------------------------------------------------------

const headAt = (ageSeconds: number) => async () =>
  measuredValue({ chainId: 50, number: 1234, timestampMs: NOW.getTime() - ageSeconds * 1000 });

describe('#1162 chain_tip_stale', () => {
  it('stays quiet for a fresh head', async () => {
    expect(fired(await evaluateConsensusRule(rule('chain_tip_stale', 300), inputs({ chainHead: headAt(10) })))).toHaveLength(0);
  });

  it('fires for a stale head', async () => {
    const c = fired(await evaluateConsensusRule(rule('chain_tip_stale', 300), inputs({ chainHead: headAt(900) })));
    expect(c).toHaveLength(1);
    expect(c[0].value).toBe(900);
    expect(c[0].fingerprintKey).toBe('chain:50');
  });

  it('does not fire when the reference RPC is unreachable', async () => {
    const r = await evaluateConsensusRule(rule('chain_tip_stale', 300), inputs());
    expect(r.measured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// missed seals
// ---------------------------------------------------------------------------

/** One row per (epoch, address); `missed` keyed by epoch. */
function seal(epoch: number, address: string, missed: number, assigned = 10): SealingRow {
  return { epoch, address, assigned, missed };
}
/** Fill an epoch with `others` quiet masternodes so ADDR_A's miss is solo. */
function quietPeers(epoch: number, count = 9): SealingRow[] {
  return Array.from({ length: count }, (_, k) => seal(epoch, '0x' + (k + 1).toString(16).padStart(40, '0'), 0));
}
const sealingOf = (rows: SealingRow[]) => async () => measuredValue(rows);

describe('#1169 analyzeMissedSeals', () => {
  it('labels an epoch network_wide above the share and solo at or below it', () => {
    const wide = [seal(1, ADDR_A, 1), seal(1, ADDR_B, 1), seal(1, '0x' + '1'.repeat(40), 0)]; // 66% miss
    const solo = [seal(2, ADDR_A, 1), ...quietPeers(2)]; // 10% miss
    const a = analyzeMissedSeals([...wide, ...solo], 33);
    expect(a.networkWideEpochs).toEqual(new Set([1]));
    const s = a.summaries.get(ADDR_A)!;
    expect(s.soloMissEpochs).toBe(1);
    expect(s.networkWideMissEpochs).toBe(1);
    // network-wide epoch excluded from the rate: 1 miss / 10 assigned
    expect(s.ratePct).toBe(10);
  });

  it('streak counts consecutive solo-miss epochs and resets on a clean epoch', () => {
    const rows = [
      seal(5, ADDR_A, 2), ...quietPeers(5),
      seal(4, ADDR_A, 1), ...quietPeers(4),
      seal(3, ADDR_A, 0), ...quietPeers(3), // clean: ends the streak
      seal(2, ADDR_A, 3), ...quietPeers(2),
    ];
    expect(analyzeMissedSeals(rows).summaries.get(ADDR_A)!.streak).toBe(2);
  });

  it('skips network-wide epochs without resetting or extending the streak', () => {
    const wide = (e: number) => [seal(e, ADDR_A, 1), ...Array.from({ length: 9 }, (_, k) => seal(e, '0x' + (k + 1).toString(16).padStart(40, '0'), 1))];
    const rows = [seal(4, ADDR_A, 1), ...quietPeers(4), ...wide(3), seal(2, ADDR_A, 1), ...quietPeers(2)];
    expect(analyzeMissedSeals(rows).summaries.get(ADDR_A)!.streak).toBe(2);
  });

  it('a missing epoch row ends the streak', () => {
    const rows = [seal(4, ADDR_A, 1), ...quietPeers(4), ...quietPeers(3), seal(2, ADDR_A, 1), ...quietPeers(2)];
    expect(analyzeMissedSeals(rows).summaries.get(ADDR_A)!.streak).toBe(1);
  });

  it('rate is null, never 0, when nothing was assigned', () => {
    const rows = [seal(1, ADDR_A, 0, 0), ...quietPeers(1)];
    expect(analyzeMissedSeals(rows).summaries.get(ADDR_A)!.ratePct).toBeNull();
  });
});

describe('#1169 missed_seal_rate / missed_seal_streak', () => {
  const rows = [
    seal(3, ADDR_A, 5), ...quietPeers(3),
    seal(2, ADDR_A, 5), ...quietPeers(2),
    seal(1, ADDR_A, 0), ...quietPeers(1),
  ];

  it('rate fires above the threshold percent for a registered masternode', async () => {
    const c = fired(await evaluateConsensusRule(rule('missed_seal_rate', 20, 3), inputs({ sealingRows: sealingOf(rows) })));
    expect(c).toHaveLength(1);
    expect(c[0].fingerprintKey).toBe(ADDR_A);
    expect(c[0].value).toBeCloseTo(33.33, 1);
  });

  it('rate does not fire at the threshold (strictly above)', async () => {
    expect(fired(await evaluateConsensusRule(rule('missed_seal_rate', 34, 3), inputs({ sealingRows: sealingOf(rows) })))).toHaveLength(0);
  });

  it('window boundary: only the last N epochs count', async () => {
    // asking for 1 epoch: the clean epoch 1 is outside, newest epoch 3 is 50%
    const spy = vi.fn(sealingOf(rows));
    await evaluateConsensusRule(rule('missed_seal_rate', 20, 1), inputs({ sealingRows: spy }));
    expect(spy).toHaveBeenCalledWith(1);
  });

  it('streak fires at K consecutive epochs', async () => {
    expect(fired(await evaluateConsensusRule(rule('missed_seal_streak', 2, 3), inputs({ sealingRows: sealingOf(rows) })))).toHaveLength(1);
    expect(fired(await evaluateConsensusRule(rule('missed_seal_streak', 3, 3), inputs({ sealingRows: sealingOf(rows) })))).toHaveLength(0);
  });

  it('a network-wide stall does not blame one operator', async () => {
    const stall = [3, 2].flatMap((e) => [seal(e, ADDR_A, 10), ...Array.from({ length: 9 }, (_, k) => seal(e, '0x' + (k + 1).toString(16).padStart(40, '0'), 10))]);
    expect(fired(await evaluateConsensusRule(rule('missed_seal_rate', 5, 3), inputs({ sealingRows: sealingOf(stall) })))).toHaveLength(0);
    expect(fired(await evaluateConsensusRule(rule('missed_seal_streak', 1, 3), inputs({ sealingRows: sealingOf(stall) })))).toHaveLength(0);
  });

  it('registered scope ignores unregistered masternodes; scope=all includes them', async () => {
    const other = [seal(3, ADDR_B, 8), seal(2, ADDR_B, 8), ...quietPeers(3), ...quietPeers(2)];
    const both = [...other, ...rows.filter((r) => r.address === ADDR_A)];
    const reg = fired(await evaluateConsensusRule(rule('missed_seal_rate', 20, 3), inputs({ sealingRows: sealingOf(both) })));
    expect(reg.map((c) => c.fingerprintKey)).toEqual([ADDR_A]);

    process.env.MISSED_SEAL_SCOPE = 'all';
    try {
      const all = fired(await evaluateConsensusRule(rule('missed_seal_rate', 20, 3), inputs({ sealingRows: sealingOf(both) })));
      expect(all.map((c) => c.fingerprintKey).sort()).toEqual([ADDR_A, ADDR_B]);
    } finally {
      delete process.env.MISSED_SEAL_SCOPE;
    }
  });

  it('is unmeasured when sealing_stats has no rows or no registered coinbase exists', async () => {
    expect((await evaluateConsensusRule(rule('missed_seal_rate', 20, 3), inputs({ sealingRows: sealingOf([]) }))).measured).toBe(false);
    const noReg = inputs({ sealingRows: sealingOf(rows), registeredAddresses: async () => unmeasured('none') });
    expect((await evaluateConsensusRule(rule('missed_seal_rate', 20, 3), noReg)).measured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// misc pure helpers
// ---------------------------------------------------------------------------

describe('helpers', () => {
  it('isConsensusAlertType recognises exactly the seven new types', () => {
    for (const t of ['penalty_applied', 'round_timeout_rate', 'quorum_margin', 'gap_block_streak', 'chain_tip_stale', 'missed_seal_rate', 'missed_seal_streak']) {
      expect(isConsensusAlertType(t)).toBe(true);
    }
    expect(isConsensusAlertType('sync_stall')).toBe(false);
  });

  it('holdsInDeadBand: above-types hold while above restore, quorum_margin while below', () => {
    expect(holdsInDeadBand('chain_tip_stale', 120, 200)).toBe(true);
    expect(holdsInDeadBand('chain_tip_stale', 120, 100)).toBe(false);
    expect(holdsInDeadBand('quorum_margin', 8, 6)).toBe(true);
    expect(holdsInDeadBand('quorum_margin', 8, 9)).toBe(false);
    expect(holdsInDeadBand('penalty_applied', 1, 5)).toBe(false);
  });

  it('bootstrap chain_tip_stale rule exists only when enabled', () => {
    expect(buildBootstrapRules().some((r) => r.id === 'bootstrap:chain_tip_stale')).toBe(false);
    process.env.ALERT_CHAIN_TIP_STALE_ENABLED = 'true';
    try {
      const r = buildBootstrapRules().find((x) => x.id === 'bootstrap:chain_tip_stale');
      expect(r?.thresholdValue).toBe(300);
    } finally {
      delete process.env.ALERT_CHAIN_TIP_STALE_ENABLED;
    }
  });
});

// ---------------------------------------------------------------------------
// Engine level
// ---------------------------------------------------------------------------

const RULE_ID = '33333333-3333-3333-3333-333333333333';

function ruleRow(conditionType: string, overrides: Record<string, unknown> = {}) {
  return {
    id: RULE_ID,
    name: `rule ${conditionType}`,
    node_id: null,
    condition_type: conditionType,
    threshold_value: 300,
    duration_minutes: 5,
    severity: 'critical',
    cooldown_minutes: 30,
    restore_threshold_value: null,
    min_breach_minutes: 0,
    expression: null,
    group_by: [],
    for_duration_minutes: 0,
    ...overrides,
  };
}

interface MockOpts {
  rules: any[];
  activeAlert?: boolean;
  states?: any[];
  silenced?: boolean;
  resolvedRows?: any[];
}

function installMock(o: MockOpts) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) return { rows: o.rules };
    if (sql.includes('FROM skynet.alert_condition_states')) return { rows: o.states ?? [] };
    if (sql.includes('SELECT id FROM skynet.alerts')) return { rows: o.activeAlert ? [{ id: 1 }] : [] };
    if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 42 }] };
    if (sql.includes("SET status = 'resolved'")) return { rows: o.resolvedRows ?? [] };
    if (sql.includes('FROM skynet.alert_silences')) {
      return {
        rows: o.silenced
          ? [{
              id: 9,
              matchers: [{ name: 'type', value: 'chain_tip_stale', is_regex: false }],
              starts_at: new Date(Date.now() - 60_000).toISOString(),
              ends_at: new Date(Date.now() + 3_600_000).toISOString(),
              reason: 'planned halt',
              created_by: 'ops',
            }]
          : [],
      };
    }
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('engine: consensus rules', () => {
  it('fires chain_tip_stale once with a chain-scoped fingerprint and delivers', async () => {
    stub.inputs = inputs({ chainHead: headAt(900) });
    installMock({ rules: [ruleRow('chain_tip_stale')] });

    const summary = await runAlertEngine({ onlyConsensus: true });

    expect(summary.totalNewAlerts).toBe(1);
    const inserts = insertCalls();
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]).toContain(computeFingerprint(RULE_ID, 'chain_tip_stale', 'chain:50'));
    expect(mockDeliverAlert).toHaveBeenCalledTimes(1);
  });

  it('does not insert a duplicate while an alert is already active (dedupe)', async () => {
    stub.inputs = inputs({ chainHead: headAt(900) });
    installMock({ rules: [ruleRow('chain_tip_stale')], activeAlert: true });

    const summary = await runAlertEngine({ onlyConsensus: true });

    expect(summary.totalNewAlerts).toBe(0);
    expect(insertCalls()).toHaveLength(0);
  });

  it('respects silences', async () => {
    stub.inputs = inputs({ chainHead: headAt(900) });
    installMock({ rules: [ruleRow('chain_tip_stale')], silenced: true });
    const summary = await runAlertEngine({ onlyConsensus: true });
    expect(summary.totalNewAlerts).toBe(0);
    expect(insertCalls()).toHaveLength(0);
    expect(mockDeliverAlert).not.toHaveBeenCalled();
  });

  it('fires nothing and touches no state when an input is unmeasured', async () => {
    stub.inputs = inputs(); // chainHead unmeasured
    installMock({ rules: [ruleRow('chain_tip_stale')] });

    const summary = await runAlertEngine({ onlyConsensus: true });

    expect(summary.totalNewAlerts).toBe(0);
    expect(summary.resolved).toBe(0);
    expect(summary.results[0]?.unmeasured).toContain('reference chain head is unmeasured');
    expect(insertCalls()).toHaveLength(0);
    const sqls = mockQuery.mock.calls.map(([s]: [string]) => s);
    expect(sqls.some((s) => s.includes("SET status = 'resolved'"))).toBe(false);
    expect(sqls.some((s) => s.includes('INSERT INTO skynet.alert_condition_states'))).toBe(false);
  });

  it('sends a resolved notice when the head advances again', async () => {
    stub.inputs = inputs({ chainHead: headAt(5) });
    installMock({
      rules: [ruleRow('chain_tip_stale')],
      resolvedRows: [{ id: 42, node_id: null, title: 'Chain halt: Chain 50', severity: 'critical', message: 'stale', triggered_at: '2026-10-20T11:00:00Z' }],
    });

    const summary = await runAlertEngine({ onlyConsensus: true });

    expect(summary.resolved).toBe(1);
    expect(mockDeliverResolution).toHaveBeenCalledTimes(1);
    expect(mockDeliverResolution.mock.calls[0]![0]).toEqual([42]);
  });

  it('hysteresis: a firing alert inside the dead band is not resolved', async () => {
    // age 200s: below the 300s threshold, above the 120s restore threshold
    stub.inputs = inputs({ chainHead: headAt(200) });
    installMock({
      rules: [ruleRow('chain_tip_stale', { restore_threshold_value: 120 })],
      states: [{
        fingerprint: computeFingerprint(RULE_ID, 'chain_tip_stale', 'chain:50'),
        rule_id: RULE_ID,
        condition_type: 'chain_tip_stale',
        node_key: 'chain:50',
        state: 'firing',
        first_breached_at: new Date(NOW.getTime() - 3600_000),
        state_changed_at: new Date(NOW.getTime() - 3600_000),
        last_value: 900,
        flap_count: 0,
        flap_window_started_at: null,
        suppressed_until: null,
      }],
    });

    const summary = await runAlertEngine({ onlyConsensus: true });

    // the fingerprint stays in the keep-set, so the resolve UPDATE excludes it
    const resolveCall = mockQuery.mock.calls.find(([s]: [string]) => typeof s === 'string' && s.includes("SET status = 'resolved'"));
    expect(resolveCall![1][1]).toContain(computeFingerprint(RULE_ID, 'chain_tip_stale', 'chain:50'));
    expect(summary.totalNewAlerts).toBe(0);
  });

  it('the default engine pass skips consensus rules', async () => {
    stub.inputs = inputs({ chainHead: headAt(900) });
    installMock({ rules: [ruleRow('chain_tip_stale')] });

    const summary = await runAlertEngine();

    expect(summary.rulesEvaluated).toBe(0);
    expect(insertCalls()).toHaveLength(0);
  });

  it('penalty_applied fires one alert per address and epoch', async () => {
    stub.inputs = inputs({
      penaltyEvents: async () =>
        measuredValue([
          { address: ADDR_A, epoch: 7, detectedAt: NOW.toISOString() },
          { address: ADDR_B, epoch: 7, detectedAt: NOW.toISOString() },
        ]),
    });
    installMock({ rules: [ruleRow('penalty_applied', { threshold_value: 1 })] });

    const summary = await runAlertEngine({ onlyConsensus: true });

    expect(summary.totalNewAlerts).toBe(2);
    const fps = insertCalls().map((c) => c[1][7]);
    expect(fps).toEqual([
      computeFingerprint(RULE_ID, 'penalty_applied', `${ADDR_A}:7`),
      computeFingerprint(RULE_ID, 'penalty_applied', `${ADDR_B}:7`),
    ]);
  });
});
