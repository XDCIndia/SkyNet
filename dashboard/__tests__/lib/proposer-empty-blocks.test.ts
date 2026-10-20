import { describe, it, expect, vi } from 'vitest';
import { proposerBlockCounts, toEmptyBlockStat } from '@/lib/db/queries/proposer-empty-blocks';

describe('toEmptyBlockStat (#1176)', () => {
  it('returns ratio 0 (not NaN) when the proposer has no blocks', () => {
    expect(toEmptyBlockStat(0, 0)).toEqual({ empty: 0, total: 0, ratio: 0 });
  });
  it('computes empty / total', () => {
    expect(toEmptyBlockStat(3, 420).ratio).toBeCloseTo(0.00714, 4);
  });
});

describe('proposerBlockCounts (#1176)', () => {
  it('uses an inclusive window bound and numeric hours', async () => {
    const exec = vi.fn().mockResolvedValue({ rows: [] });
    await proposerBlockCounts(exec, 50, 24);
    const [sql, params] = exec.mock.calls[0]!;
    expect(sql).toContain('block_ts >= NOW() - make_interval(hours => $2::int)');
    expect(sql).toContain('tx_count = 0');
    expect(params).toEqual([50, 24]);
  });

  it('lowercases the miner filter and converts xdc prefix', async () => {
    const exec = vi.fn().mockResolvedValue({ rows: [] });
    await proposerBlockCounts(exec, 50, 168, 'XDCAbCdEf0000000000000000000000000000000001');
    const [sql, params] = exec.mock.calls[0]!;
    expect(sql).toContain('LOWER(miner) = $3');
    expect(params[2]).toBe('0xabcdef0000000000000000000000000000000001');
  });

  it('maps pg string counts to numbers', async () => {
    const exec = vi.fn().mockResolvedValue({ rows: [{ miner: '0xaa', total: '420', empty: '3' }] });
    expect(await proposerBlockCounts(exec, 50, 24)).toEqual([{ miner: '0xaa', total: 420, empty: 3 }]);
  });
});
