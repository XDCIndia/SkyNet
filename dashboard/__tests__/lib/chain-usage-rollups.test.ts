/**
 * Unit tests for the chain usage rollups (issue #671):
 *   - one rollup cycle issues the set-based upsert and reports the summary
 *   - degradation: missing migration tables idle quietly, other DB errors
 *     are reported (never thrown)
 *   - read helper builds the filtered query for /api/v1/chain/usage and
 *     reports storageReady=false when the migration is missing
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  runChainUsageRollups,
  getChainUsageRollups,
  type ChainUsageRollupRow,
} from '@/lib/chain-usage-rollups';
import { mockQuery } from '@/lib/test-utils';

beforeEach(() => {
  mockQuery.mockReset();
});

describe('runChainUsageRollups', () => {
  it('upserts the rollups and reports chains/rows stored', async () => {
    const calls: string[] = [];
    const queryFn = vi.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ rows_total: 42, chains: 2 }] };
      }
      return { rows: [] };
    });

    const summary = await runChainUsageRollups({ queryFn });

    expect(calls[0]).toContain('INSERT INTO skynet.chain_usage_rollups');
    // Rollups derive from the indexed chain data (migration 199).
    expect(calls[0]).toContain('skynet.chain_transactions');
    expect(calls[0]).toContain('skynet.chain_blocks');
    // All three granularities are computed in one pass.
    for (const period of ['day', 'week', 'month']) {
      expect(calls[0]).toContain(`'${period}'`);
    }
    expect(summary).toEqual({
      chainsProcessed: 2,
      rowsStored: 42,
      errored: false,
      tableMissing: false,
    });
  });

  it('idles quietly when the migration tables are missing', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.chain_usage_rollups" does not exist');
    });

    const summary = await runChainUsageRollups({ queryFn });

    expect(summary.tableMissing).toBe(true);
    expect(summary.errored).toBe(false);
    expect(summary.rowsStored).toBe(0);
  });

  it('reports other DB failures without throwing', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('connection terminated');
    });

    const summary = await runChainUsageRollups({ queryFn });

    expect(summary.errored).toBe(true);
    expect(summary.tableMissing).toBe(false);
  });
});

describe('getChainUsageRollups', () => {
  const ROW: ChainUsageRollupRow = {
    chain_id: 50,
    period: 'day',
    period_start: '2026-07-26',
    active_addresses: '123',
    new_addresses: '7',
    tx_count: '999',
    computed_at: '2026-07-27T00:00:00.000Z',
  };

  it('filters by period, chain and bucket bounds', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });

    const { rows, storageReady } = await getChainUsageRollups({
      period: 'week',
      chainId: 50,
      from: '2026-07-01',
      to: '2026-07-31',
      limit: 25,
    });

    expect(storageReady).toBe(true);
    expect(rows).toEqual([ROW]);

    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('FROM skynet.chain_usage_rollups');
    expect(sql).toContain('period = $1');
    expect(sql).toContain('chain_id = $2');
    expect(sql).toContain('period_start >= $3::date');
    expect(sql).toContain('period_start <= $4::date');
    expect(sql).toContain('LIMIT $5');
    expect(params).toEqual(['week', 50, '2026-07-01', '2026-07-31', 25]);
  });

  it('defaults to the period only when no filters are given', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await getChainUsageRollups({ period: 'day', limit: 90 });

    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).not.toContain('chain_id =');
    expect(sql).not.toContain('period_start >=');
    expect(params).toEqual(['day', 90]);
  });

  it('reports storageReady=false when the migration table is missing', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.chain_usage_rollups" does not exist')
    );

    const { rows, storageReady } = await getChainUsageRollups({ period: 'month', limit: 12 });

    expect(storageReady).toBe(false);
    expect(rows).toEqual([]);
  });

  it('rethrows unexpected DB errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection terminated'));

    await expect(getChainUsageRollups({ period: 'day', limit: 90 })).rejects.toThrow(
      'connection terminated'
    );
  });
});
