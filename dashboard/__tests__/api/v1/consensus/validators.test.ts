import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/consensus/validators/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// #818: the route previously instantiated its own pg Pool (mocked via
// mockPgClient in test-utils) and called client.query directly. It now uses
// the shared query() helper from '@/lib/db', which routes through mockQuery.
// All queries resolve to empty rows by default.
function validatorQueryCall(): [string, unknown[]] {
  const call = mockQuery.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('FROM skynet.masternode_snapshots')
  );
  expect(call).toBeDefined();
  return call as [string, unknown[]];
}

describe('GET /api/v1/consensus/validators parameter binding (#356)', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('binds limit as a $n parameter instead of interpolating it', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=50&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toContain('LIMIT $2');
    expect(sql).not.toContain('LIMIT 50');
    expect(params).toEqual([7, 50]);
  });

  it('binds filter and limit sequentially when a status filter is given', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=10&filter=active&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toContain('AND status = $2');
    expect(sql).toContain('LIMIT $3');
    expect(params).toEqual([7, 'active', 10]);
  });

  it('falls back to the default limit on non-numeric input instead of failing', async () => {
    const req = createMockRequest('GET', '/api/v1/consensus/validators?limit=abc&epoch=7');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const [sql, params] = validatorQueryCall();
    expect(sql).toMatch(/LIMIT \$\d+/);
    expect(params[params.length - 1]).toBe(100);
  });

  it('falls back to the current epoch on non-numeric epoch input', async () => {
    // epoch=abc -> NaN -> 0 -> route queries for the latest epoch first.
    const req = createMockRequest('GET', '/api/v1/consensus/validators?epoch=abc');
    const res = await GET(req);

    expect(res.status).toBe(200);
    // #835: the epoch lookup no longer reads node_metrics.consensus_epoch
    // (NULL in every row — see lib/consensus-epoch.ts) — it reads the
    // latest epoch out of skynet.masternode_snapshots instead, with no
    // `WHERE epoch = $n` filter (that's the *next* query, which fetches the
    // validators for that epoch).
    const epochLookup = mockQuery.mock.calls.find(
      ([sql]) =>
        typeof sql === 'string' &&
        sql.includes('FROM skynet.masternode_snapshots') &&
        !sql.includes('WHERE epoch')
    );
    expect(epochLookup, 'expected a masternode_snapshots epoch lookup with no epoch filter').toBeDefined();
    expect(epochLookup![0]).not.toContain('consensus_epoch');
  });
});

describe('GET /api/v1/consensus/validators measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  it('reports overallScore: null and measured: false when validator_performance has no row (the confirmed #883 gap), never a fabricated 0', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('FROM skynet.validator_performance')) {
        // #883: validator_performance is confirmed empty in production —
        // every validator/epoch lookup returns zero rows.
        return { rows: [] };
      }
      if (typeof sql === 'string' && sql.includes('FROM skynet.masternode_snapshots')) {
        return {
          rows: [
            { address: '0xaaa', status: 'active', epoch: 7, stake_xdc: '1000', collected_at: '2026-01-01T00:00:00Z' },
            { address: '0xbbb', status: 'active', epoch: 7, stake_xdc: '2000', collected_at: '2026-01-01T00:00:00Z' },
          ],
        };
      }
      return { rows: [] };
    });

    const req = createMockRequest('GET', '/api/v1/consensus/validators?epoch=7');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.validators).toHaveLength(2);
    for (const v of body.data.validators) {
      expect(v.measured).toBe(false);
      expect(v.overallScore).toBeNull();
      expect(v.unmeasuredReason).toMatch(/validator_performance/);
    }
    // The summary must not silently average unmeasured validators in as 0s —
    // that would report every validator a "low performer".
    expect(body.data.summary.measuredCount).toBe(0);
    expect(body.data.summary.averageScore).toBeNull();
    expect(body.data.summary.lowPerformers).toBe(0);
    expect(body.data.summary.highPerformers).toBe(0);
    expect(body.data.summary.unmeasuredReason).toMatch(/validator_performance/);
  });

  it('reports measured: true and the real score for a validator with a performance row, and keeps a genuinely low score reachable (red must not become unreachable)', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('FROM skynet.validator_performance')) {
        return {
          rows: [
            {
              address: '0xaaa',
              uptime_percent: 12.5,
              blocks_produced: 1,
              blocks_expected: 100,
              block_production_rate: 1,
              votes_participated: 1,
              votes_expected: 100,
              vote_participation_percent: 1,
              qc_contributions: 0,
              qc_contribution_percent: 0,
              missed_blocks: 99,
              gap_blocks_created: 5,
              overall_score: 8,
              calculated_at: '2026-01-01T00:00:00Z',
            },
          ],
        };
      }
      if (typeof sql === 'string' && sql.includes('FROM skynet.masternode_snapshots')) {
        return {
          rows: [{ address: '0xaaa', status: 'active', epoch: 7, stake_xdc: '1000', collected_at: '2026-01-01T00:00:00Z' }],
        };
      }
      return { rows: [] };
    });

    const req = createMockRequest('GET', '/api/v1/consensus/validators?epoch=7');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    const validator = body.data.validators[0];
    expect(validator.measured).toBe(true);
    expect(validator.overallScore).toBe(8);
    expect(validator.unmeasuredReason).toBeUndefined();
    // A genuinely measured, genuinely bad score must still surface as a low
    // performer — the contract only withholds a verdict when unmeasured.
    expect(body.data.summary.measuredCount).toBe(1);
    expect(body.data.summary.lowPerformers).toBe(1);
    expect(body.data.summary.averageScore).toBe(8);
  });
});
