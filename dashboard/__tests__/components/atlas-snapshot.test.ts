import { describe, expect, it, vi } from 'vitest';
import { fetchAtlasNodes } from '@/components/atlas/snapshot';
import { STATS_NODES_SNAPSHOT_SQL } from '@/lib/stats-payload';

describe('Atlas node snapshots', () => {
  it('uses only the capped node view and keeps the public field allowlist', async () => {
    const read = vi.fn(async () => ({ rows: [{
      name: 'node-192.0.2.45', node_ip: '192.0.2.45', chain_id: 50,
      is_active: true, client_type: 'geth', block_height: '123',
    }] }));
    const rows = await fetchAtlasNodes(read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(STATS_NODES_SNAPSHOT_SQL);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ chainId: 50, blockNumber: 123, family: 'Geth' });
    expect(Object.keys(rows[0]!).sort()).toEqual([
      'active', 'blockNumber', 'chainId', 'country', 'family', 'lastSeen',
      'latencyMs', 'name', 'peers', 'syncing',
    ]);
    expect(JSON.stringify(rows)).not.toContain('192.0.2.45');
  });

  it('distinguishes a failed read from an empty fleet', async () => {
    expect(await fetchAtlasNodes(async () => ({ rows: [] }))).toEqual([]);
    await expect(fetchAtlasNodes(async () => { throw new Error('unavailable'); }))
      .rejects.toThrow('unavailable');
  });
});
