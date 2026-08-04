/**
 * Regression tests for issue #819 — GET /api/v1/consensus/gap-blocks parsed
 * `hours` with no upper bound and interpolated it raw into 5 SQL statements,
 * so a caller could force a full-table scan (e.g. hours=87600 for "10
 * years"). Worse, the default (24h) already cost ~1.16s via an external
 * merge sort from COUNT(DISTINCT block_height) — the same O(n log n) sort
 * shape that #803 left behind after a range-only fix. The fix must both
 * clamp `hours` and remove the sort at the default value.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/consensus/gap-blocks/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const gapRow = {
  block_number: '100',
  epoch_number: 1,
  round_number: 1,
  expected_producer: '0xabc0000000000000000000000000000000000a',
  actual_producer: '0xabc0000000000000000000000000000000000b',
  gap_type: 'missed_turn',
  time_to_next_block_ms: 2000,
  detected_at: new Date().toISOString(),
};

function mockGapBlocksQueries(
  overrides: Partial<{
    gaps: object[];
    count: number;
    offenders: object[];
    hourly: object[];
    totalBlocks: number;
    /** #883: skynet.gap_blocks all-time existence check. Defaults to true — every
     *  pre-existing test in this file assumes a table with real (mocked) rows. */
    hasEverRecorded: boolean;
  }> = {}
) {
  const {
    gaps = [gapRow],
    count = 1,
    offenders = [],
    hourly = [],
    totalBlocks = 1000,
    hasEverRecorded = true,
  } = overrides;

  mockQuery
    .mockResolvedValueOnce({ rows: gaps }) // gapsResult
    .mockResolvedValueOnce({ rows: [{ total: String(count) }] }) // countResult
    .mockResolvedValueOnce({ rows: offenders }) // offendersResult
    .mockResolvedValueOnce({ rows: hourly }) // hourlyResult
    .mockResolvedValueOnce({ rows: [{ total: String(totalBlocks) }] }) // totalBlocksResult
    .mockResolvedValueOnce({ rows: [{ has_ever_recorded: hasEverRecorded }] }); // everRecordedResult
}

describe('GET /api/v1/consensus/gap-blocks — hours clamp (#819)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('defaults to 24 hours when no hours param is given', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const [, params] = mockQuery.mock.calls[1] as [string, unknown[]]; // countResult
    expect(params).toEqual([24]);
  });

  it('clamps an over-max hours value (10 years) down to the 168h ceiling', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?hours=87600');
    await GET(req);
    const [, params] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(params).toEqual([168]);
  });

  it('clamps an under-min (zero/negative) hours value up to 1', async () => {
    mockGapBlocksQueries();
    let req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?hours=0');
    await GET(req);
    expect((mockQuery.mock.calls[1] as [string, unknown[]])[1]).toEqual([1]);

    mockQuery.mockReset();
    mockGapBlocksQueries();
    req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?hours=-5');
    await GET(req);
    expect((mockQuery.mock.calls[1] as [string, unknown[]])[1]).toEqual([1]);
  });

  it('falls back to the default for a non-numeric hours value', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?hours=banana');
    await GET(req);
    const [, params] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(params).toEqual([24]);
  });

  it('binds hours as a query parameter, never interpolated raw into SQL text', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?hours=999999');
    await GET(req);
    for (const call of mockQuery.mock.calls) {
      const [sql] = call as [string, unknown[]];
      expect(sql).not.toContain('999999');
      expect(sql).not.toMatch(/INTERVAL '\d+ hours'/);
    }
  });

  it('the total-blocks query has no COUNT(DISTINCT ...) external-sort-prone aggregate (#803 regression)', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const totalBlocksCall = mockQuery.mock.calls[4] as [string, unknown[]];
    expect(totalBlocksCall[0]).not.toMatch(/COUNT\(DISTINCT/i);
    expect(totalBlocksCall[0]).toMatch(/MAX\(block_height\)/);
    expect(totalBlocksCall[0]).toMatch(/MIN\(block_height\)/);
  });

  it('returns 200 with a well-formed gapRate on the happy path', async () => {
    mockGapBlocksQueries({ totalBlocks: 500, count: 5 });
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.gapRate).toBeCloseTo(1, 2); // 5 / 500 * 100 = 1
  });

  it('still bounds the (already-clamped) limit param', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?limit=9999');
    await GET(req);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]]; // gapsResult: [limit, hours]
    expect(params[0]).toBe(100);
  });
});

/**
 * Regression tests for the post-merge `limit` 500s: `Math.min(parseInt(raw
 * || '20'), 100)` had no NaN guard and no lower bound. `limit=abc` ->
 * parseInt -> NaN -> Math.min(NaN, 100) -> NaN -> `LIMIT $1` with a NaN
 * parameter -> Postgres throws -> 500. `limit=-5` -> Math.min(-5, 100) -> -5
 * -> a syntactically invalid LIMIT -> 500. Verified live and unauthenticated
 * against production. Fixed by clamping the same way `hours` already is.
 */
describe('GET /api/v1/consensus/gap-blocks — limit clamp (post-merge fix)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 200 (not 500) for a non-numeric limit, falling back to the default', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?limit=abc');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(20);
  });

  it('returns 200 (not 500) for a negative limit, clamped up to the floor', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?limit=-5');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(1);
  });

  it('clamps a zero limit up to 1', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?limit=0');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(1);
  });

  it('clamps an over-max limit down to 100', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks?limit=99999');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(100);
  });

  it('defaults to 20 when no limit param is given', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(20);
  });
});

/**
 * Regression tests for the gap-rate denominator (totalBlocks). node_metrics
 * mixes mainnet, apothem, and private/devnet chains, plus block_height = 0
 * sentinel rows from `blockHeight || 0` coercion in both heartbeat routes.
 * MAX(block_height) - MIN(block_height) + 1 across all of that is not a
 * meaningful "blocks in window" count for any single chain. Verified against
 * production (read-only): mixed-chain range was ~65,013,265 for a 24h
 * window vs ~3,606,199 once scoped to mainnet (chain_id 50) nodes only and
 * 0-sentinel rows excluded — roughly 18x smaller and dimensionally sane.
 */
describe('GET /api/v1/consensus/gap-blocks — totalBlocks denominator (gap-rate fix)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('scopes the totalBlocks query to a single chain (mainnet) via skynet.nodes', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const totalBlocksCall = mockQuery.mock.calls[4] as [string, unknown[]];
    expect(totalBlocksCall[0]).toMatch(/node_id IN\s*\(\s*SELECT id FROM skynet\.nodes WHERE chain_id = \$2/i);
    expect(totalBlocksCall[1]).toEqual([24, 50]);
  });

  it('excludes block_height = 0 sentinel rows from the totalBlocks query', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const totalBlocksCall = mockQuery.mock.calls[4] as [string, unknown[]];
    expect(totalBlocksCall[0]).toMatch(/block_height > 0/);
    expect(totalBlocksCall[0]).not.toMatch(/block_height IS NOT NULL/);
  });
});

/**
 * #883 — skynet.gap_blocks is a confirmed no-writer gap table
 * (__tests__/lib/table-writer-guard.test.ts). Before this fix, a windowed
 * `COUNT(*)` of 0 against a table nothing has ever written to was reported
 * as `totalGapBlocks: 0, gapRate: 0` — the exact "absent data rendered as a
 * healthy value" defect #883 exists to burn down, already fixed for this
 * same table in app/api/v1/consensus/health-score/route.ts and
 * services/consensus-war-room.ts but never retrofitted onto this sibling
 * endpoint, which app/dashboard/consensus/page.tsx also renders directly
 * (the "Gap Rate" / "Total Gap Blocks (24h)" tiles).
 */
describe('GET /api/v1/consensus/gap-blocks — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reports measured: false with a reason naming the actual cause when gap_blocks has never been written', async () => {
    // gaps left at the default (non-empty) so recentGapBlocks stays non-empty
    // and the route never falls through to its node_metrics fallback query —
    // that fallback is a separate concern (per-block signal), not mocked
    // here; count/hasEverRecorded are what this test exercises.
    mockGapBlocksQueries({ count: 0, totalBlocks: 500, hasEverRecorded: false });
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data.measured).toBe(false);
    expect(body.data.unmeasuredReason).toMatch(/no writer for skynet\.gap_blocks/);
    // #850's exact failure mode, mirrored for gap_blocks: totalGapBlocks/gapRate
    // must not be presented as a genuine "zero gaps" reading when unmeasured.
    expect(body.data.totalGapBlocks).toBe(0);
    expect(body.data.gapRate).toBe(0);
  });

  it('reports measured: true (no unmeasuredReason) once gap_blocks has ever recorded a row', async () => {
    mockGapBlocksQueries({ totalBlocks: 500, count: 5, hasEverRecorded: true });
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    const res = await GET(req);
    const body = await res.json();

    expect(body.data.measured).toBe(true);
    expect(body.data.unmeasuredReason).toBeUndefined();
  });

  it('queries all-time existence with no time window (EXISTS, not a windowed COUNT)', async () => {
    mockGapBlocksQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/gap-blocks');
    await GET(req);
    const everRecordedCall = mockQuery.mock.calls[5] as [string, unknown[] | undefined];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.gap_blocks\s*\)/i);
    expect(everRecordedCall[0]).not.toMatch(/INTERVAL/i);
  });
});
