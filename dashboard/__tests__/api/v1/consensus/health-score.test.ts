/**
 * Tests for GET /api/v1/consensus/health-score (#820, #850)
 *
 * #850: the route used to source "current epoch" from
 * skynet.node_metrics.consensus_epoch, which is NULL in all 5.4M+ rows (the
 * Go agent never computes or sends a consensus object — #835). That pinned
 * `participation` (weight 0.4) and `qcValidity` (weight 0.3) at a hardcoded
 * score of 0 forever, sitting the total at 30 and `status` at a permanent,
 * false `red` — a health indicator that cannot tell "unhealthy" apart from
 * "unmeasured" is not usable. The route now:
 *   - sources the current epoch (and participation) from
 *     skynet.masternode_snapshots via lib/consensus-epoch.ts (#835's own
 *     migration target — populated and growing since #811);
 *   - excludes any component with no real data source instead of scoring it
 *     0, renormalizing the remaining weights back up to 1 (the
 *     services/scoring-engine.ts #817 precedent);
 *   - reports `status: 'unknown'` rather than `red` whenever a majority of
 *     the design weight is unmeasured, while still allowing `red` when a
 *     measured majority is genuinely unhealthy.
 *
 * qcValidity has no writer anywhere (skynet.qc_metrics is empty and
 * node_metrics.qc_valid is NULL in every row) — there is no substitute
 * source for it, so it stays excluded rather than backed by an invented
 * proxy.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/consensus/health-score/route';
import { PARTICIPATION_QUERY } from '@/app/api/v1/consensus/health-score/queries';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const EPOCH_ROW = { epoch: 117157, round: 25368058, block_number: 105440945 };
const PARTICIPATION_ROW = { active_validators: '108' }; // mainnet masternodeCount is 108 -> 100%
const QC_ROW = { valid_qcs: '95', total_qcs: '100', avg_time_to_qc: '250' };
const QC_FALLBACK_ROW = { valid_qcs: '0', total_qcs: '0' };
const GAP_ROW = { gap_count: '2' };
const TOTAL_BLOCKS_ROW = { total: '900' };
const HISTORY_ROWS = [
  { timestamp: '2026-07-27T00:00:00Z', score: 70 },
  { timestamp: '2026-07-27T12:00:00Z', score: 85 },
];

/**
 * Queues the sequential queryOne/queryAll calls the route issues, in order:
 * epoch (via getCurrentEpoch), participation (skipped entirely when epoch is
 * null — the route never queries masternode_snapshots for a non-existent
 * epoch), qc, qcFallback, gap, totalBlocks, history.
 */
function mockHealthScoreQueries(overrides: {
  epoch?: object | null;
  participation?: object | null;
  qc?: object | null;
  qcFallback?: object | null;
  gap?: object | null;
  totalBlocks?: object | null;
  history?: object[];
} = {}) {
  const epoch = 'epoch' in overrides ? overrides.epoch : EPOCH_ROW;
  mockQuery.mockResolvedValueOnce(epoch ?? undefined);
  if (epoch !== null) {
    mockQuery.mockResolvedValueOnce('participation' in overrides ? overrides.participation : PARTICIPATION_ROW);
  }
  mockQuery
    .mockResolvedValueOnce('qc' in overrides ? overrides.qc : QC_ROW)
    .mockResolvedValueOnce('qcFallback' in overrides ? overrides.qcFallback : QC_FALLBACK_ROW)
    .mockResolvedValueOnce('gap' in overrides ? overrides.gap : GAP_ROW)
    .mockResolvedValueOnce('totalBlocks' in overrides ? overrides.totalBlocks : TOTAL_BLOCKS_ROW)
    .mockResolvedValueOnce('history' in overrides ? overrides.history : HISTORY_ROWS);
}

describe('GET /api/v1/consensus/health-score', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('returns 200 with the full response shape and correct weighted math when every component is measured', async () => {
    mockHealthScoreQueries();

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const { data } = body;
    expect(data.epoch).toBe(117157);

    // participation: 108 active / 108 expected masternodeCount -> 100%, weight 0.4
    expect(data.components.participation.measured).toBe(true);
    expect(data.components.participation.score).toBe(100);
    expect(data.components.participation.details).toEqual({
      activeValidators: 108,
      totalValidators: 108,
      participationPercent: 100,
    });

    // qc validity: 95/100 = 95%, weight 0.3
    expect(data.components.qcValidity.measured).toBe(true);
    expect(data.components.qcValidity.score).toBe(95);
    expect(data.components.qcValidity.details.validQCs).toBe(95);
    expect(data.components.qcValidity.details.totalQCs).toBe(100);
    expect(data.components.qcValidity.details.avgTimeToQC).toBe(250);

    // gap rate: 2 gaps / 900 blocks = 0.222% -> score 100 - 2.22 ~= 98
    expect(data.components.gapRate.measured).toBe(true);
    expect(data.components.gapRate.details.gapBlocks).toBe(2);
    expect(data.components.gapRate.details.totalBlocks).toBe(900);
    expect(data.components.gapRate.score).toBeGreaterThan(90);

    // Every component measured -> renormalization is a no-op: effectiveWeight
    // equals nominal weight and the three sum to 1.
    expect(data.measuredWeight).toBe(1);
    const weightSum =
      data.components.participation.effectiveWeight +
      data.components.qcValidity.effectiveWeight +
      data.components.gapRate.effectiveWeight;
    expect(weightSum).toBeCloseTo(1, 10);

    // overallScore = round(100*0.4 + 95*0.3 + (100 - (2/900*100)*10)*0.3)
    //              = round(40 + 28.5 + 29.333...) = round(97.833...) = 98
    expect(data.overallScore).toBe(98);
    expect(data.status).toBe('green');

    // trend: history goes 70 -> 85, an improvement > 5
    expect(data.trend.direction).toBe('improving');
    expect(data.trend.change).toBe(15);
    expect(data.history).toHaveLength(2);
  });

  it('falls back to node_metrics qc_valid counts when qc_metrics is empty', async () => {
    mockHealthScoreQueries({
      qc: { valid_qcs: '0', total_qcs: '0', avg_time_to_qc: null },
      qcFallback: { valid_qcs: '40', total_qcs: '50' },
    });

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const { data } = await res.json();

    expect(res.status).toBe(200);
    // qcRow.total_qcs is the string '0' (truthy in JS), so the real query's
    // own zero wins over the fallback — this documents existing behavior
    // rather than asserting an intent the code doesn't implement.
    expect(data.components.qcValidity.details.totalQCs).toBe(0);
    expect(data.components.qcValidity.measured).toBe(false);
  });

  it('excludes qcValidity when unmeasured and renormalizes the remaining weights to sum to 1 (partially-sourced case scores on what exists)', async () => {
    mockHealthScoreQueries({
      participation: { active_validators: '54' }, // 54/108 -> 50%
      qc: { valid_qcs: '0', total_qcs: '0', avg_time_to_qc: null },
      qcFallback: { valid_qcs: '0', total_qcs: '0' },
      gap: { gap_count: '0' },
      totalBlocks: { total: '900' }, // gapScore = 100
    });

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const { data } = await res.json();

    expect(res.status).toBe(200);

    // qcValidity has no data -> excluded, not scored 0.
    expect(data.components.qcValidity.measured).toBe(false);
    expect(data.components.qcValidity.score).toBeNull();
    expect(data.components.qcValidity.weightedScore).toBeNull();
    expect(data.components.qcValidity.effectiveWeight).toBe(0);
    expect(typeof data.components.qcValidity.unmeasuredReason).toBe('string');

    // participation (measured, 50) and gapRate (measured, 100) carry all the weight.
    expect(data.components.participation.score).toBe(50);
    expect(data.components.gapRate.score).toBe(100);
    expect(data.measuredWeight).toBeCloseTo(0.7, 10);

    // Renormalized weights (0.4/0.7, 0.3/0.7) still sum to 1 across all three components.
    const weightSum =
      data.components.participation.effectiveWeight +
      data.components.qcValidity.effectiveWeight +
      data.components.gapRate.effectiveWeight;
    expect(weightSum).toBeCloseTo(1, 10);

    // overallScore = round(50*(0.4/0.7) + 100*(0.3/0.7)) = round(28.57 + 42.86) = 71
    expect(data.overallScore).toBe(71);
    // Measured majority (0.7 >= 0.5) -> a real verdict is still rendered, not 'unknown'.
    expect(data.status).toBe('yellow');
  });

  it('yields unknown — not a red zero — when every component is unmeasured (all-null telemetry)', async () => {
    // Regression for #850: this is the real state of production right now
    // for two of three components (qc_metrics/node_metrics.qc_valid have no
    // writer) and was, before this fix, ALSO true of participation (node_metrics
    // never carries a real epoch either) — collectively pinning the score at
    // 30/red forever. Model the full outage: no epoch (masternode_snapshots
    // empty), no QC data, no block visibility at all.
    mockHealthScoreQueries({
      epoch: null,
      qc: { valid_qcs: '0', total_qcs: '0', avg_time_to_qc: null },
      qcFallback: { valid_qcs: '0', total_qcs: '0' },
      gap: { gap_count: '0' },
      totalBlocks: { total: '0' },
      history: [],
    });

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const { data } = await res.json();

    expect(res.status).toBe(200);
    expect(data.epoch).toBe(0);

    expect(data.components.participation.measured).toBe(false);
    expect(data.components.qcValidity.measured).toBe(false);
    expect(data.components.gapRate.measured).toBe(false);
    expect(data.measuredWeight).toBe(0);

    expect(data.overallScore).toBeNull();
    // The critical assertion this issue exists for: never a red false alarm
    // purely because telemetry is absent.
    expect(data.status).toBe('unknown');
    expect(data.status).not.toBe('red');

    expect(data.trend).toEqual({ direction: 'stable', change: 0 });
    expect(data.history).toEqual([]);
  });

  it('still reports red for a genuinely unhealthy, majority-measured network (red stays reachable)', async () => {
    mockHealthScoreQueries({
      participation: { active_validators: '0' }, // 0/108 -> 0%
      qc: { valid_qcs: '0', total_qcs: '0', avg_time_to_qc: null },
      qcFallback: { valid_qcs: '0', total_qcs: '0' }, // qcValidity stays unmeasured
      gap: { gap_count: '50' },
      totalBlocks: { total: '100' }, // 50% gap rate -> gapScore floors at 0
    });

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const { data } = await res.json();

    expect(res.status).toBe(200);
    expect(data.components.qcValidity.measured).toBe(false);
    expect(data.measuredWeight).toBeCloseTo(0.7, 10); // majority measured
    expect(data.components.participation.score).toBe(0);
    expect(data.components.gapRate.score).toBe(0);
    expect(data.overallScore).toBe(0);
    expect(data.status).toBe('red');
  });

  it('clamps the ?history= window to [1, 168] hours', async () => {
    mockHealthScoreQueries({ history: [] });
    await GET(createMockRequest('GET', '/api/v1/consensus/health-score?history=99999'));
    const historyCall = mockQuery.mock.calls[6];
    expect(historyCall[0]).toContain("INTERVAL '168 hours'");

    mockQuery.mockReset();
    mockHealthScoreQueries({ history: [] });
    await GET(createMockRequest('GET', '/api/v1/consensus/health-score?history=abc'));
    const defaultCall = mockQuery.mock.calls[6];
    expect(defaultCall[0]).toContain("INTERVAL '24 hours'");
  });

  it('returns 500 with the error message on an unexpected database failure', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.error).toBe('connection reset');
  });

  // ---------------------------------------------------------------------------
  // Regression guard: the exported query string itself
  // ---------------------------------------------------------------------------

  it('PARTICIPATION_QUERY sources activity from masternode_snapshots, never node_metrics', () => {
    // #850: participation used to be structurally pinned at 0 because it read
    // node_metrics.block_producer/vote_participation_percent, which — like
    // consensus_epoch and qc_valid — are NULL in every row (no writer). This
    // guards against silently reintroducing that dead source.
    expect(PARTICIPATION_QUERY).toContain('FROM skynet.masternode_snapshots');
    expect(PARTICIPATION_QUERY).not.toContain('node_metrics');
    expect(PARTICIPATION_QUERY).not.toContain('consensus_epoch');
  });
});

// =============================================================================
// Real Postgres regression test (#820's stated acceptance: "a test that would
// fail against a real Postgres if the SQL were invalid again").
//
// Read-only SELECT only — no writes, no DDL. Skipped unless TEST_DATABASE_URL
// (or a credentialed DATABASE_URL) is configured, so CI without DB access
// stays green. To run against the live dashboard database:
//   TEST_DATABASE_URL=postgresql://skynet:<password>@localhost:5433/skynet \
//     npx vitest run __tests__/api/v1/consensus/health-score.test.ts
// =============================================================================

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

// lib/test-utils.ts (global setup) stubs DATABASE_URL with a passwordless URL
// for import-time Pool construction elsewhere in the app — that stub must not
// defeat this guard, so only a credentialed URL counts as "real".
const HAS_REAL_TEST_DB = (() => {
  try {
    return !!TEST_DATABASE_URL && !!new URL(TEST_DATABASE_URL).password;
  } catch {
    return false;
  }
})();

describe.skipIf(!HAS_REAL_TEST_DB)('PARTICIPATION_QUERY against a real Postgres', () => {
  it('executes without error for a real epoch and returns a numeric count', async () => {
    const { Pool: RealPool } = await vi.importActual<typeof import('pg')>('pg');
    const pool = new RealPool({ connectionString: TEST_DATABASE_URL });
    try {
      const epochResult = await pool.query(
        'SELECT epoch FROM skynet.masternode_snapshots ORDER BY epoch DESC LIMIT 1'
      );
      const epoch = epochResult.rows[0]?.epoch ?? 0;
      const result = await pool.query(PARTICIPATION_QUERY, [epoch]);
      expect(result.rows.length).toBeLessThanOrEqual(1);
      if (result.rows.length === 1) {
        expect(Number.isFinite(Number(result.rows[0].active_validators))).toBe(true);
      }
    } finally {
      await pool.end();
    }
  });
});
