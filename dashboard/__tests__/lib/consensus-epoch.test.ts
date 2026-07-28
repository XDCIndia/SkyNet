/**
 * lib/consensus-epoch.ts — #835.
 *
 * skynet.node_metrics.consensus_epoch is NULL in all 4.7M+ rows: the Go
 * agent never computes or sends a consensus_epoch value (grep confirms zero
 * epoch/consensus references in agent/*.go), so every consumer that read it
 * to answer "what's the current epoch?" silently got 0/empty rather than an
 * error. getCurrentEpoch() replaces that dead source with
 * skynet.masternode_snapshots, which #811 already wired a real writer for.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { mockQuery } from '@/lib/test-utils';

describe('getCurrentEpoch (#835)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reads the latest epoch from skynet.masternode_snapshots, not node_metrics.consensus_epoch', async () => {
    mockQuery.mockResolvedValueOnce({ epoch: 117156, round: 25368058, block_number: 105440945 });

    const result = await getCurrentEpoch();

    expect(result).toEqual({ epoch: 117156, round: 25368058, blockNumber: 105440945 });
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.masternode_snapshots');
    expect(sql).not.toContain('node_metrics');
    expect(sql).not.toContain('consensus_epoch');
  });

  it('returns null when masternode_snapshots has no rows yet, rather than fabricating epoch 0', async () => {
    mockQuery.mockResolvedValueOnce(undefined);

    const result = await getCurrentEpoch();

    expect(result).toBeNull();
  });

  it('coerces string numerics (as pg returns for bigint-ish columns) to numbers', async () => {
    mockQuery.mockResolvedValueOnce({ epoch: '42', round: null, block_number: null });

    const result = await getCurrentEpoch();

    expect(result).toEqual({ epoch: 42, round: null, blockNumber: null });
  });
});
