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
