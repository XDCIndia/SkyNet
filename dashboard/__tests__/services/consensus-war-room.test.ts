/**
 * Tests for services/consensus-war-room.ts's getHealthState() (#896).
 *
 * #896: /war-room's health block read skynet.consensus_health (0 rows, no
 * writer) and fell back to a hardcoded `{ direction: 'stable', change: 0 }`
 * trend in two places — presented as fact on the public, embeddable
 * /war-room page (ACL opened for the XDC Foundation in #824). This module
 * also never applied the #850 measured/unmeasured contract to its
 * participation/qcValidity/gapRate scoring at all, so overallScore/status
 * were computed from whatever the (mostly unwritten) source tables happened
 * to contain, exactly the "absent data rendered as healthy" defect class
 * #850/#882 fixed elsewhere.
 *
 * getHealthState() now goes through lib/measured-contract.ts's
 * combineComponents()/computeTrend() (the #883 extraction of that
 * contract), the same helper app/api/v1/consensus/health-score/route.ts
 * uses. getHealthState() is exported (unlike its getXState() siblings)
 * specifically so it can be tested here in isolation — getWarRoomState()
 * itself calls five of these concurrently via Promise.all, whose real
 * mock-call interleaving is not worth reconstructing for a unit test.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getHealthState } from '@/services/consensus-war-room';
import { mockQuery } from '@/lib/test-utils';

const PARTICIPATION_ROW = { avg_p: '95.5' };
const QC_ROW = { valid: '95', total: '100' };
const QC_FALLBACK_ROW = { valid: '0', total: '0' };
const GAP_EVER_RECORDED_ROW = { has_ever_recorded: true };
const GAPS_ROW = { count: '2' };
const BLOCKS_ROW = { total: '900' };
const CONSENSUS_HEALTH_EVER_RECORDED_ROW = { has_ever_recorded: true };
const HISTORY_ROWS = [
  { timestamp: '2026-07-27T00:00:00Z', score: 70 },
  { timestamp: '2026-07-27T12:00:00Z', score: 85 },
];

/**
 * Queues the sequential queryOne/queryAll calls getHealthState() issues, in
 * order: participation, qc, qcFallback, gapEverRecorded, gaps, blocks,
 * consensusHealthEverRecorded, history.
 */
function mockHealthStateQueries(overrides: {
  participation?: object | null;
  qc?: object | null;
  qcFallback?: object | null;
  gapEverRecorded?: object | null;
  gaps?: object | null;
  blocks?: object | null;
  consensusHealthEverRecorded?: object | null;
  history?: object[];
} = {}) {
  mockQuery
    .mockResolvedValueOnce('participation' in overrides ? overrides.participation : PARTICIPATION_ROW)
    .mockResolvedValueOnce('qc' in overrides ? overrides.qc : QC_ROW)
    .mockResolvedValueOnce('qcFallback' in overrides ? overrides.qcFallback : QC_FALLBACK_ROW)
    .mockResolvedValueOnce('gapEverRecorded' in overrides ? overrides.gapEverRecorded : GAP_EVER_RECORDED_ROW)
    .mockResolvedValueOnce('gaps' in overrides ? overrides.gaps : GAPS_ROW)
    .mockResolvedValueOnce('blocks' in overrides ? overrides.blocks : BLOCKS_ROW)
    .mockResolvedValueOnce(
      'consensusHealthEverRecorded' in overrides ? overrides.consensusHealthEverRecorded : CONSENSUS_HEALTH_EVER_RECORDED_ROW
    )
    .mockResolvedValueOnce('history' in overrides ? overrides.history : HISTORY_ROWS);
}

describe('getHealthState (#896)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('returns a fully-measured response with weights summing to 1 when every source has data', async () => {
    mockHealthStateQueries();

    const { health, available } = await getHealthState();

    expect(health.components.participation.measured).toBe(true);
    expect(health.components.qcValidity.measured).toBe(true);
    expect(health.components.gapRate.measured).toBe(true);
    expect(health.measuredWeight).toBe(1);

    const weightSum =
      health.components.participation.effectiveWeight +
      health.components.qcValidity.effectiveWeight +
      health.components.gapRate.effectiveWeight;
    expect(weightSum).toBeCloseTo(1, 10);

    expect(health.overallScore).not.toBeNull();
    expect(health.status).not.toBe('unknown');
    expect(available).toBe(true);
  });

  it('#896: trend is unmeasured — never a fabricated "stable" — when consensus_health has never been written to', async () => {
    mockHealthStateQueries({
      consensusHealthEverRecorded: { has_ever_recorded: false },
      history: [],
    });

    const { health, available } = await getHealthState();

    expect(health.trend.measured).toBe(false);
    expect(health.trend.direction).toBeNull();
    expect(health.trend.direction).not.toBe('stable');
    expect(health.trend.change).toBeNull();
    expect(health.trend.change).not.toBe(0);
    expect(health.trend.unmeasuredReason).toBe(
      'no writer for skynet.consensus_health (table has never been populated)'
    );
    expect(health.history).toEqual([]);
    // "available" (drives the UI's "health history: awaiting snapshots"
    // footer) must track the trend/consensus_health writer state specifically.
    expect(available).toBe(false);
  });

  it('reports a real trend direction once consensus_health has a writer and >= 2 points in the window', async () => {
    mockHealthStateQueries();

    const { health } = await getHealthState();

    expect(health.trend.measured).toBe(true);
    expect(health.trend.direction).toBe('improving');
    expect(health.trend.change).toBe(15);
  });

  it('reports participation unmeasured (not a fabricated 0%) when node_metrics has no qualifying rows', async () => {
    mockHealthStateQueries({ participation: { avg_p: null } });

    const { health } = await getHealthState();

    expect(health.components.participation.measured).toBe(false);
    expect(health.components.participation.score).toBeNull();
    expect(health.components.participation.unmeasuredReason).toMatch(/vote_participation_percent|block_producer/);
  });

  it('reports qcValidity unmeasured (not a fabricated 0%) when both qc_metrics and the node_metrics fallback are empty', async () => {
    mockHealthStateQueries({
      qc: { valid: '0', total: '0' },
      qcFallback: { valid: '0', total: '0' },
    });

    const { health } = await getHealthState();

    expect(health.components.qcValidity.measured).toBe(false);
    expect(health.components.qcValidity.score).toBeNull();
    expect(health.components.qcValidity.weightedScore).toBeNull();
    expect(health.components.qcValidity.effectiveWeight).toBe(0);
  });

  it('does not score gapRate a perfect 100 off an all-time-empty gap_blocks table (the #850 mirror-image bug)', async () => {
    mockHealthStateQueries({
      gapEverRecorded: { has_ever_recorded: false },
      gaps: { count: '0' },
      blocks: { total: '900' },
    });

    const { health } = await getHealthState();

    expect(health.components.gapRate.measured).toBe(false);
    expect(health.components.gapRate.score).toBeNull();
    expect(health.components.gapRate.unmeasuredReason).toBe(
      'no writer for skynet.gap_blocks (table has never been populated)'
    );
  });

  it('yields overallScore null and status unknown — never a fabricated verdict — when every component is unmeasured', async () => {
    mockHealthStateQueries({
      participation: { avg_p: null },
      qc: { valid: '0', total: '0' },
      qcFallback: { valid: '0', total: '0' },
      gapEverRecorded: { has_ever_recorded: false },
      gaps: { count: '0' },
      blocks: { total: '0' },
    });

    const { health } = await getHealthState();

    expect(health.measuredWeight).toBe(0);
    expect(health.overallScore).toBeNull();
    expect(health.status).toBe('unknown');
    expect(health.status).not.toBe('red');
  });

  it('still reports red for a genuinely unhealthy, majority-measured network — red stays reachable', async () => {
    mockHealthStateQueries({
      participation: { avg_p: '2' }, // 2% participation
      qc: { valid: '0', total: '0' },
      qcFallback: { valid: '0', total: '0' }, // qcValidity stays unmeasured
      gapEverRecorded: { has_ever_recorded: true },
      gaps: { count: '80' },
      blocks: { total: '100' }, // 80% gap rate -> gapScore floors at 0
    });

    const { health } = await getHealthState();

    expect(health.components.qcValidity.measured).toBe(false);
    expect(health.measuredWeight).toBeCloseTo(0.7, 10); // participation (0.4) + gapRate (0.3)
    expect(health.overallScore).toBeLessThan(50);
    expect(health.status).toBe('red');
  });
});
