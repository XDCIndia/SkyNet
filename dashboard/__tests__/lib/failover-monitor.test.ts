import { describe, it, expect } from 'vitest';
import {
  evaluateSample,
  initialMonitorState,
  parseMonitorState,
  validatePairInput,
  type PairMonitorEvent,
  type PairMonitorState,
  type PairSample,
} from '@/lib/failover-monitor';

const WINDOW = 120; // seconds
const T0 = 1_800_000_000_000; // fixed epoch ms for determinism

function sample(
  primarySigning: boolean,
  standbySigning: boolean,
  offsetSecs: number,
): PairSample {
  return { primarySigning, standbySigning, observedAt: T0 + offsetSecs * 1000 };
}

/** Fold a sequence of samples, collecting all events. */
function run(samples: PairSample[]): { state: PairMonitorState; events: PairMonitorEvent[] } {
  let state = initialMonitorState();
  const events: PairMonitorEvent[] = [];
  for (const s of samples) {
    const r = evaluateSample(state, s, WINDOW);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
}

describe('evaluateSample — baseline', () => {
  it('establishes the active node on first observation without events', () => {
    const { state, events } = run([sample(true, false, 0)]);
    expect(events).toHaveLength(0);
    expect(state.activeNode).toBe('primary');
    expect(state.primaryLastSignedAt).toBe(T0);
  });

  it('keeps the previous active node while neither node signs', () => {
    const { state, events } = run([
      sample(true, false, 0),
      sample(false, false, 30),
      sample(false, false, 60),
    ]);
    expect(events).toHaveLength(0);
    expect(state.activeNode).toBe('primary');
  });

  it('ignores steady-state signing by the active node', () => {
    const { events } = run([
      sample(true, false, 0),
      sample(true, false, 30),
      sample(true, false, 60),
    ]);
    expect(events).toHaveLength(0);
  });
});

describe('evaluateSample — planned failover (acceptance: no concurrent alert)', () => {
  it('records a failover with TTR when standby starts only after primary stopped', () => {
    const { state, events } = run([
      sample(true, false, 0), // primary signing
      sample(false, false, 30), // primary observed stopped
      sample(false, true, 90), // standby starts afterwards
    ]);

    const concurrent = events.filter((e) => e.type === 'concurrent_signing');
    expect(concurrent).toHaveLength(0);

    const failovers = events.filter((e) => e.type === 'failover');
    expect(failovers).toHaveLength(1);
    expect(failovers[0]).toMatchObject({
      type: 'failover',
      fromNode: 'primary',
      toNode: 'standby',
      fromLastSignedAt: T0,
      toFirstSignedAt: T0 + 90_000,
      ttrSeconds: 90,
    });
    expect(state.activeNode).toBe('standby');
  });

  it('records a failback to the primary as a second failover event', () => {
    const { events } = run([
      sample(true, false, 0),
      sample(false, false, 30),
      sample(false, true, 90), // failover to standby
      sample(false, false, 200), // standby stops (outside the window)
      sample(true, false, 260), // primary takes over again
    ]);

    const failovers = events.filter((e) => e.type === 'failover');
    expect(failovers).toHaveLength(2);
    expect(failovers[1]).toMatchObject({
      fromNode: 'standby',
      toNode: 'primary',
      fromLastSignedAt: T0 + 90_000,
      toFirstSignedAt: T0 + 260_000,
      ttrSeconds: 170,
    });
    expect(events.filter((e) => e.type === 'concurrent_signing')).toHaveLength(0);
  });
});

describe('evaluateSample — concurrent signing (double-sign precursor)', () => {
  it('fires one concurrent-signing event when both nodes sign in the same sample', () => {
    const { events } = run([
      sample(true, false, 0),
      sample(true, true, 10), // mistimed failover: both active
    ]);

    const concurrent = events.filter((e) => e.type === 'concurrent_signing');
    expect(concurrent).toHaveLength(1);
    // Overlap began when the later signing run (standby) started.
    expect(concurrent[0]).toMatchObject({
      overlapStartedAt: T0 + 10_000,
      detectedAt: T0 + 10_000,
    });
  });

  it('fires only once per overlap episode and again after it clears', () => {
    const { events } = run([
      sample(true, true, 0),
      sample(true, true, 30), // same episode — no duplicate
      sample(true, false, 200), // standby silent past the window — episode clears
      sample(true, true, 260), // new episode
    ]);

    const concurrent = events.filter((e) => e.type === 'concurrent_signing');
    expect(concurrent).toHaveLength(2);
    expect(concurrent[0]).toMatchObject({ overlapStartedAt: T0 });
    expect(concurrent[1]).toMatchObject({ overlapStartedAt: T0 + 260_000 });
  });

  it('counts a node last seen signing within the detection window as concurrent', () => {
    const { events } = run([
      sample(false, true, 0), // standby signing
      sample(true, false, 30), // standby missed/stopped but within window, primary starts
    ]);

    expect(events.some((e) => e.type === 'concurrent_signing')).toBe(true);
  });

  it('does not flag a node whose last signature is older than the window', () => {
    const { events } = run([
      sample(false, true, 0), // standby signing
      sample(true, false, 200), // 200s later — outside the 120s window
    ]);

    expect(events.some((e) => e.type === 'concurrent_signing')).toBe(false);
  });

  it('records the mistimed failover transition with a zero TTR (overlap covered the gap)', () => {
    const { events } = run([
      sample(true, false, 0),
      sample(true, true, 10), // standby starts while primary still signing
      sample(false, true, 20), // primary stops — transition completes
    ]);

    const failovers = events.filter((e) => e.type === 'failover');
    expect(failovers).toHaveLength(1);
    expect(failovers[0]).toMatchObject({
      fromNode: 'primary',
      toNode: 'standby',
      fromLastSignedAt: T0 + 10_000,
      toFirstSignedAt: T0 + 10_000,
      ttrSeconds: 0,
    });
  });
});

describe('parseMonitorState', () => {
  it('returns the initial state for missing or malformed cursors', () => {
    expect(parseMonitorState(null)).toEqual(initialMonitorState());
    expect(parseMonitorState('garbage')).toEqual(initialMonitorState());
    expect(parseMonitorState(42)).toEqual(initialMonitorState());
  });

  it('keeps valid fields and drops invalid ones', () => {
    const parsed = parseMonitorState({
      activeNode: 'standby',
      primaryLastSignedAt: T0,
      standbySigning: true,
      concurrentSince: 'not-a-number',
      primaryRunStart: null,
    });
    expect(parsed.activeNode).toBe('standby');
    expect(parsed.primaryLastSignedAt).toBe(T0);
    expect(parsed.standbySigning).toBe(true);
    expect(parsed.concurrentSince).toBeNull();
  });
});

describe('validatePairInput', () => {
  it('accepts a valid pair with defaults applied', () => {
    const result = validatePairInput({ primaryNode: 'mn-a', standbyNode: 'mn-b' });
    expect(result.valid).toBe(true);
    expect(result.value).toEqual({
      primaryNode: 'mn-a',
      standbyNode: 'mn-b',
      label: null,
      enabled: true,
      detectionWindowSecs: 120,
    });
  });

  it('rejects identical primary and standby nodes', () => {
    const result = validatePairInput({ primaryNode: 'mn-a', standbyNode: 'mn-a' });
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/different nodes/);
  });

  it('requires both node names', () => {
    expect(validatePairInput({ standbyNode: 'mn-b' }).valid).toBe(false);
    expect(validatePairInput({ primaryNode: 'mn-a' }).valid).toBe(false);
    expect(validatePairInput({}).valid).toBe(false);
  });

  it('rejects out-of-range detection windows', () => {
    expect(
      validatePairInput({ primaryNode: 'a', standbyNode: 'b', detectionWindowSecs: 5 }).valid,
    ).toBe(false);
    expect(
      validatePairInput({ primaryNode: 'a', standbyNode: 'b', detectionWindowSecs: 7200 }).valid,
    ).toBe(false);
    expect(
      validatePairInput({ primaryNode: 'a', standbyNode: 'b', detectionWindowSecs: 300 }).valid,
    ).toBe(true);
  });

  it('rejects non-boolean enabled and oversized labels', () => {
    expect(
      validatePairInput({ primaryNode: 'a', standbyNode: 'b', enabled: 'yes' }).valid,
    ).toBe(false);
    expect(
      validatePairInput({ primaryNode: 'a', standbyNode: 'b', label: 'x'.repeat(256) }).valid,
    ).toBe(false);
  });
});
