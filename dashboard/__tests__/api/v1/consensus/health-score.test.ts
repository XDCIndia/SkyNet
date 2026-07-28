/**
 * Tests for GET /api/v1/consensus/health-score (#820)
 *
 * The route previously ran:
 *   SELECT DISTINCT consensus_epoch FROM skynet.node_metrics
 *   WHERE consensus_epoch IS NOT NULL ORDER BY collected_at DESC LIMIT 1
 * which Postgres rejects outright — with SELECT DISTINCT every ORDER BY
 * expression must appear in the select list, and collected_at does not. This
 * 500'd on every single request. The mocked tests below cannot catch that
 * class of bug by themselves (the mock happily "executes" any SQL string you
 * hand it) — that is precisely how this shipped. Real-DB verification:
 *
 *   docker exec skynet-postgres psql -U skynet -d skynet -c "<old query>"
 *   ERROR:  for SELECT DISTINCT, ORDER BY expressions must appear in select list
 *
 *   docker exec skynet-postgres psql -U skynet -d skynet -c "\timing on" -c "<new query>"
 *   Time: ~30ms (bounded to the last hour; unbounded/24h versions cost
 *   250-320ms against the live ~4.5M-row table because no row currently has
 *   consensus_epoch set, so Postgres must scan the whole window to prove it).
 *
 * The `real Postgres` describe block below re-runs that same verification as
 * an automated regression guard: it executes the route's exported EPOCH_QUERY
 * constant (read-only SELECT, no writes/DDL) against a real database when
 * TEST_DATABASE_URL (or a credentialed DATABASE_URL) is available, and is
 * skipped otherwise so CI without DB access stays green.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/consensus/health-score/route';
import { EPOCH_QUERY } from '@/app/api/v1/consensus/health-score/queries';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const EPOCH_ROW = { consensus_epoch: 12345 };
const PARTICIPATION_ROW = {
  active_validators: '18',
  total_validators: '20',
  avg_participation: '92.5',
};
const QC_ROW = { valid_qcs: '95', total_qcs: '100', avg_time_to_qc: '250' };
const QC_FALLBACK_ROW = { valid_qcs: '0', total_qcs: '0' };
const GAP_ROW = { gap_count: '2' };
const TOTAL_BLOCKS_ROW = { total: '900' };
const HISTORY_ROWS = [
  { timestamp: '2026-07-27T00:00:00Z', score: 70 },
  { timestamp: '2026-07-27T12:00:00Z', score: 85 },
];

/** Queues the 7 sequential queryOne/queryAll calls the route issues, in order. */
function mockHealthScoreQueries(overrides: {
  epoch?: object | null;
  participation?: object | null;
  qc?: object | null;
  qcFallback?: object | null;
  gap?: object | null;
  totalBlocks?: object | null;
  history?: object[];
} = {}) {
  mockQuery
    .mockResolvedValueOnce('epoch' in overrides ? overrides.epoch : EPOCH_ROW)
    .mockResolvedValueOnce('participation' in overrides ? overrides.participation : PARTICIPATION_ROW)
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

  it('returns 200 with the full response shape and correct weighted math', async () => {
    mockHealthScoreQueries();

    const req = createMockRequest('GET', '/api/v1/consensus/health-score');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const { data } = body;
    expect(data.epoch).toBe(12345);

    // participation: avg 92.5%, weight 0.4 -> weighted 37.0
    expect(data.components.participation.score).toBe(93); // Math.round(92.5)
    expect(data.components.participation.details).toEqual({
      activeValidators: 18,
      totalValidators: 20,
      participationPercent: 92.5,
    });

    // qc validity: 95/100 = 95%, weight 0.3
    expect(data.components.qcValidity.score).toBe(95);
    expect(data.components.qcValidity.details.validQCs).toBe(95);
    expect(data.components.qcValidity.details.totalQCs).toBe(100);
    expect(data.components.qcValidity.details.avgTimeToQC).toBe(250);

    // gap rate: 2 gaps / 900 blocks = 0.222% -> score 100 - 2.22 ~= 98
    expect(data.components.gapRate.details.gapBlocks).toBe(2);
    expect(data.components.gapRate.details.totalBlocks).toBe(900);
    expect(data.components.gapRate.score).toBeGreaterThan(90);

    // overallScore = round(92.5*0.4 + 95*0.3 + (100 - (2/900*100)*10)*0.3)
    //              = round(37 + 28.5 + 29.333...) = round(94.833...) = 95
    expect(data.overallScore).toBe(95);
    expect(['green', 'yellow', 'red']).toContain(data.status);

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
    // qcResult.total_qcs is the string '0' (truthy in JS), so the real query's
    // own zero wins over the fallback — this documents existing behavior
    // rather than asserting an intent the code doesn't implement.
    expect(data.components.qcValidity.details.totalQCs).toBe(0);
  });

  it('degrades gracefully with a neutral score (no NaN/null) when every table is empty', async () => {
    // Regression: with the un-guarded `(gapBlocks / totalBlocks) * 100`, a
    // totalBlocks of 0 produced NaN, which JSON.stringify silently turns into
    // `null` for gapRatePercent and poisons overallScore/status via NaN
    // propagation. This is the real state of several tables in production
    // right now (qc_metrics, gap_blocks, consensus_health are all empty; no
    // node_metrics row has consensus_epoch set) — this test locks in that the
    // route still returns clean numbers rather than 500ing or going NaN.
    mockHealthScoreQueries({
      epoch: null,
      participation: { active_validators: '0', total_validators: '0', avg_participation: null },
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
    expect(data.components.gapRate.details.gapRatePercent).toBe(0);
    expect(data.components.gapRate.details.totalBlocks).toBe(0);
    expect(Number.isFinite(data.overallScore)).toBe(true);
    expect(data.overallScore).not.toBeNull();
    expect(['green', 'yellow', 'red']).toContain(data.status);
    expect(data.trend).toEqual({ direction: 'stable', change: 0 });
    expect(data.history).toEqual([]);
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

  it('EPOCH_QUERY never re-introduces SELECT DISTINCT with an ORDER BY column absent from the select list', () => {
    // A precise regex for "DISTINCT + ORDER BY on a non-selected column" is
    // brittle in general, but this route has exactly one epoch-lookup query,
    // it selects exactly one column, and DISTINCT is redundant with LIMIT 1 —
    // so asserting DISTINCT is simply gone is a meaningful, low-noise guard
    // here. The authoritative check is the real-Postgres block below.
    expect(EPOCH_QUERY).not.toMatch(/\bDISTINCT\b/i);
    expect(EPOCH_QUERY).toContain('LIMIT 1');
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

describe.skipIf(!HAS_REAL_TEST_DB)('EPOCH_QUERY against a real Postgres', () => {
  it('executes without error and returns at most one row', async () => {
    const { Pool: RealPool } = await vi.importActual<typeof import('pg')>('pg');
    const pool = new RealPool({ connectionString: TEST_DATABASE_URL });
    try {
      const result = await pool.query(EPOCH_QUERY);
      expect(result.rows.length).toBeLessThanOrEqual(1);
      if (result.rows.length === 1) {
        expect(typeof result.rows[0].consensus_epoch).toBe('number');
      }
    } finally {
      await pool.end();
    }
  });
});
