import { describe, it, expect, vi } from 'vitest';
import { recordReorg, listReorgs } from '@/lib/reorg-events';

describe('recordReorg (#1144)', () => {
  it('inserts one row with serialised hashes and node ids', async () => {
    const q = vi.fn().mockResolvedValue([]);
    const ok = await recordReorg(
      {
        chainId: 50, depth: 4, forkBlock: 100, oldHeadHash: '0xa', newHeadHash: '0xb',
        droppedHashes: ['0xa'], nodeIds: ['n1'], source: 'indexer',
      },
      q
    );
    expect(ok).toBe(true);
    expect(q).toHaveBeenCalledTimes(1);
    expect(q.mock.calls[0][1]).toEqual([50, 4, 100, '0xa', '0xb', '["0xa"]', '["n1"]', 'indexer']);
  });

  it('swallows write failures and returns false', async () => {
    const q = vi.fn().mockRejectedValue(new Error('db down'));
    await expect(
      recordReorg(
        { chainId: 50, depth: 1, forkBlock: 1, oldHeadHash: null, newHeadHash: null, source: 'indexer' },
        q
      )
    ).resolves.toBe(false);
  });
});

describe('listReorgs (#1144)', () => {
  it('applies chain, since and minDepth filters newest first with a capped limit', async () => {
    const q = vi.fn().mockResolvedValue([{ id: 1 }]);
    const since = new Date('2026-01-01T00:00:00Z');
    await listReorgs({ chainId: 50, since, minDepth: 3, limit: 99999 }, q);
    const [sql, params] = q.mock.calls[0];
    expect(sql).toContain('chain_id = $1');
    expect(sql).toContain('detected_at >= $2');
    expect(sql).toContain('depth >= $3');
    expect(sql).toContain('ORDER BY detected_at DESC');
    expect(params).toEqual([50, since.toISOString(), 3, 500]);
  });

  it('returns null when the table is missing', async () => {
    const q = vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code: '42P01' }));
    await expect(listReorgs({}, q)).resolves.toBeNull();
  });
});
