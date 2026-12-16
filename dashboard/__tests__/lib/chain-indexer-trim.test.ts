import { describe, it, expect, vi } from 'vitest';
import { trimOldExtraData } from '@/lib/chain-indexer';

describe('trimOldExtraData', () => {
  it('loops full batches, stops on a short one, and only shortens extra_data', async () => {
    const counts = [3, 3, 1];
    const q = vi.fn(async () => ({ rows: [], rowCount: counts.shift() ?? 0 }));
    expect(await trimOldExtraData(q as any, 24, 3)).toBe(7);
    expect(q).toHaveBeenCalledTimes(3);
    const [sql, params] = q.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/UPDATE skynet\.chain_blocks SET extra_data = LEFT\(extra_data, 66\)/);
    expect(sql).not.toMatch(/DELETE/i);
    expect(params).toEqual([24, 3]);
  });
});
