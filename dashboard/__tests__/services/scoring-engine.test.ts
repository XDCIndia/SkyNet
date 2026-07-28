import { describe, it, expect, beforeEach, vi } from 'vitest';
import { scoreNode, leaderboard, scoreValidators } from '@/services/scoring-engine';
import { mockQuery } from '@/lib/test-utils';

const NODE_ID = '11111111-1111-1111-1111-111111111111';

const baseNode = {
  id: NODE_ID,
  network: 'mainnet',
  block_height: '1000000',
  peer_count: 12,
  last_seen: new Date().toISOString(),
};

beforeEach(() => {
  mockQuery.mockReset();
});

describe('scoring-engine: scoreNode', () => {
  it('queries the fully qualified skynet.nodes table', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    await scoreNode(NODE_ID);

    const nodeLookup = mockQuery.mock.calls[0][0] as string;
    const maxQuery = mockQuery.mock.calls[1][0] as string;
    expect(nodeLookup).toContain('FROM skynet.nodes');
    expect(maxQuery).toContain('FROM skynet.nodes');
    expect(nodeLookup).not.toMatch(/FROM\s+nodes\b/);
  });

  it('references block_height, not the invalid block_number column', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    await scoreNode(NODE_ID);

    for (const [sql] of mockQuery.mock.calls) {
      expect(sql as string).not.toContain('block_number');
    }
    expect(mockQuery.mock.calls[1][0] as string).toContain('MAX(block_height)');
  });

  it('scores a node at head with full peers as grade A', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    expect(score.nodeId).toBe(NODE_ID);
    expect(score.syncScore).toBe(1);
    expect(score.peerScore).toBe(1);
    expect(score.uptimeScore).toBe(1);
    expect(score.grade).toBe('A');
  });

  it('penalizes sync gap computed from bigint strings', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ ...baseNode, block_height: '999500' }] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    expect(score.syncScore).toBeCloseTo(0.5);
  });

  it('throws when the node does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(scoreNode(NODE_ID)).rejects.toThrow('Node not found');
  });
});

describe('scoring-engine: leaderboard', () => {
  it('queries skynet.nodes ordered by block_height', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await leaderboard('mainnet', 10);

    expect(result).toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const sql = mockQuery.mock.calls[0][0] as string;
    expect(sql).toContain('FROM skynet.nodes');
    expect(sql).toContain('ORDER BY block_height DESC');
    expect(sql).not.toContain('block_number');
  });

  it('sorts scored nodes by composite descending and skips failures', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'a' }, { id: 'b' }] });
    // node a: at head -> high score
    mockQuery
      .mockResolvedValueOnce({ rows: [{ ...baseNode, id: 'a' }] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });
    // node b: far behind -> low score
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...baseNode, id: 'b', block_height: '0', peer_count: 0, last_seen: null }],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const result = await leaderboard();

    expect(result).toHaveLength(2);
    expect(result[0]!.nodeId).toBe('a');
    expect(result[1]!.nodeId).toBe('b');
    expect(result[0]!.composite).toBeGreaterThan(result[1]!.composite);
  });
});

describe('scoring-engine: resourceScore (#817)', () => {
  it('joins the latest node_metrics row instead of using a hardcoded constant', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    await scoreNode(NODE_ID);

    const nodeLookup = mockQuery.mock.calls[0][0] as string;
    expect(nodeLookup).toContain('skynet.node_metrics');
    expect(nodeLookup).toContain('ORDER BY collected_at DESC');
  });

  it('derives resourceScore from cpu/memory/disk headroom, not a fixed 0.7', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...baseNode, lm_cpu_percent: 20, lm_memory_percent: 40, lm_disk_percent: 60 }],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    // headroom = 1 - pct/100 -> 0.8, 0.6, 0.4 -> average 0.6
    expect(score.resourceScore).toBeCloseTo(0.6);
    expect(score.resourceScore).not.toBe(0.7);
  });

  it('falls back to the denormalized nodes.* columns when there is no node_metrics row', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...baseNode, cpu_percent: 0, memory_percent: 0, disk_percent: 0 }],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    expect(score.resourceScore).toBeCloseTo(1); // 0% used everywhere -> full headroom
  });

  it('clamps out-of-range readings instead of letting them skew the average', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...baseNode, lm_cpu_percent: 150, lm_memory_percent: -10, lm_disk_percent: 50 }],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    // clamped -> 0, 1, 0.5 -> average 0.5
    expect(score.resourceScore).toBeCloseTo(0.5);
  });

  it('returns resourceScore: null (not 0) when a node has no resource telemetry at all', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] }) // no lm_* / cpu_percent fields present
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    expect(score.resourceScore).toBeNull();
  });

  it('renormalizes the remaining weights (sync/peers/uptime) when resourceScore is null', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseNode] }) // at head, full peers, fresh -> 1/1/1, no resource data
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const score = await scoreNode(NODE_ID);

    expect(score.resourceScore).toBeNull();
    // (0.35 + 0.25 + 0.25) / (0.35 + 0.25 + 0.25) * 1 == 1, not 0.85 (which is
    // what you'd get if a null resourceScore were silently treated as 0).
    expect(score.composite).toBeCloseTo(1);
    expect(score.grade).toBe('A');
  });
});

describe('scoring-engine: scoreValidators', () => {
  const ADDR_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ADDR_B = '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  it('returns an empty map without querying when no addresses are given', async () => {
    const result = await scoreValidators([]);
    expect(result.size).toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('matches validators to skynet.nodes by coinbase, case-insensitively', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...baseNode, id: 'node-a', coinbase: ADDR_A }],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const result = await scoreValidators([ADDR_A, ADDR_B]);

    const [sql, params] = mockQuery.mock.calls[0] as [string, any[]];
    expect(sql).toContain('FROM skynet.nodes');
    expect(sql).toContain('LOWER(coinbase) = ANY($2)');
    expect(params[0]).toBe('mainnet');
    expect(params[1]).toEqual([ADDR_A, ADDR_B.toLowerCase()]);

    expect(result.get(ADDR_A)?.nodeId).toBe('node-a');
    expect(result.get(ADDR_A)?.grade).toBe('A');
    // ADDR_B has no matching node -> absent from the map
    expect(result.has(ADDR_B.toLowerCase())).toBe(false);
  });

  it('prefers the node at the highest block height when several share a coinbase', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          { ...baseNode, id: 'ahead', coinbase: ADDR_A, block_height: '1000000' },
          { ...baseNode, id: 'behind', coinbase: ADDR_A, block_height: '999000' },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ max: '1000000' }] });

    const result = await scoreValidators([ADDR_A]);

    expect(result.size).toBe(1);
    expect(result.get(ADDR_A)?.nodeId).toBe('ahead');
  });
});
