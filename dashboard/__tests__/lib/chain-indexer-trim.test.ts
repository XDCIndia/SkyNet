import { describe, it, expect, vi } from 'vitest';
import { trimOldExtraData } from '@/lib/chain-indexer';

describe('trimOldExtraData', () => {
  it('walks each chain cursor window in PK ranges and only shortens extra_data', async () => {
    const q = vi.fn(async (sql: string) =>
      sql.includes('chain_indexer_state')
        ? { rows: [{ chain_id: 50, last_indexed_block: '25' }, { chain_id: 51, last_indexed_block: '5' }] }
        : ({ rows: [], rowCount: 2 } as any));
    // window 20, chunk 10: chain 50 -> [5..14],[15..24],[25..34]; chain 51 -> [0..9]
    expect(await trimOldExtraData(q as any, 24, 20, 10)).toBe(8);
    const updates = q.mock.calls.slice(1) as unknown as [string, unknown[]][];
    expect(updates.map(([, p]) => p)).toEqual([[50, 5, 14, 24], [50, 15, 24, 24], [50, 25, 34, 24], [51, 0, 9, 24]]);
    for (const [sql] of updates) {
      expect(sql).toMatch(/SET extra_data = LEFT\(extra_data, 66\)/);
      expect(sql).toMatch(/chain_id = \$1 AND number BETWEEN \$2 AND \$3/);
      expect(sql).not.toMatch(/DELETE|ctid/i);
    }
  });
});
