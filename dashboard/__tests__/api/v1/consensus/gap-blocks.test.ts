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
  }> = {}
) {
  const {
    gaps = [gapRow],
    count = 1,
    offenders = [],
    hourly = [],
    totalBlocks = 1000,
  } = overrides;

  mockQuery
    .mockResolvedValueOnce({ rows: gaps }) // gapsResult
    .mockResolvedValueOnce({ rows: [{ total: String(count) }] }) // countResult
    .mockResolvedValueOnce({ rows: offenders }) // offendersResult
    .mockResolvedValueOnce({ rows: hourly }) // hourlyResult
    .mockResolvedValueOnce({ rows: [{ total: String(totalBlocks) }] }); // totalBlocksResult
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
