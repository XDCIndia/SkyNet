/**
 * #1192 — net2030 visibility, G1..G4 lib behaviour against fixtures captured
 * from the public RPC (see __tests__/fixtures/net2030-rpc.ts). No network, no DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockQuery } from '@/lib/test-utils';

const { rpcCallForChain, chainSpecificRpcUrl } = vi.hoisted(() => ({
  rpcCallForChain: vi.fn(),
  chainSpecificRpcUrl: vi.fn(),
}));
vi.mock('@/lib/rpc', () => ({ rpcCallForChain, chainSpecificRpcUrl }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import {
  parseMasternodesSnapshot,
  collectChainMasternodeSnapshot,
  collectAllChainMasternodeSnapshots,
  getChainValidatorSetCounts,
} from '@/lib/chain-masternode-snapshot';
import { liveQuorumFromRpcResult, validatorSetForChain } from '@/lib/xdpos-panel';
import { forkStatus } from '@/lib/network-upgrades';
import { balFromHeader, classifyBal, collectBalPresence } from '@/lib/bal-presence';
import { parseClientBuild } from '@/lib/clients';
import {
  NET2030_MASTERNODES,
  NET2030_HEADER_POST_FORK,
  NET2030_HEADER_PRE_FORK,
  NET2030_CLIENT_VERSION,
} from '../fixtures/net2030-rpc';

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue([]);
  rpcCallForChain.mockReset();
  chainSpecificRpcUrl.mockReset();
  chainSpecificRpcUrl.mockReturnValue('http://167.235.13.113:8530');
});

describe('G1 validator set', () => {
  it('parses the lowercase net2030 response into 6 active rows; epoch derived from the block', () => {
    const snap = parseMasternodesSnapshot(2030, NET2030_MASTERNODES)!;
    expect(snap.rows).toHaveLength(6);
    expect(snap.rows.every((r) => r.status === 'active')).toBe(true);
    expect(snap.rows.map((r) => r.address)).toEqual(NET2030_MASTERNODES.masternodes);
    expect(snap.blockNumber).toBe(102953);
    expect(snap.epoch).toBe(Math.floor(102953 / 900));
  });

  it('keeps standby/penalty from the capitalised mainnet shape and never double-counts', () => {
    const a = '0x' + 'aa'.repeat(20);
    const b = '0x' + 'bb'.repeat(20);
    const c = '0x' + 'cc'.repeat(20);
    const snap = parseMasternodesSnapshot(51, { Number: 10, Epoch: 7, Masternodes: [a], Standbynodes: [b, a], Penalty: [c] })!;
    expect(snap.epoch).toBe(7);
    expect(snap.rows).toEqual([
      { address: a, status: 'active' },
      { address: b, status: 'standby' },
      { address: c, status: 'penalized' },
    ]);
  });

  it('refuses unusable responses instead of fabricating a set', () => {
    expect(parseMasternodesSnapshot(2030, null)).toBeNull();
    expect(parseMasternodesSnapshot(2030, { number: 1, masternodes: [] })).toBeNull();
    expect(parseMasternodesSnapshot(2030, { number: 1, masternodes: ['nope'] })).toBeNull();
    expect(parseMasternodesSnapshot(2030, { masternodes: NET2030_MASTERNODES.masternodes })).toBeNull();
  });

  it('liveQuorum for 2030 is 4 of 6 (ceil 2/3) while mainnet keeps floor(2n/3)+1', () => {
    const q = liveQuorumFromRpcResult(2030, NET2030_MASTERNODES as any);
    expect(q.measured).toBe(true);
    if (q.measured) {
      expect(q.value.masternodeCount).toBe(6);
      expect(q.value.quorum).toBe(4);
    }
    const m = liveQuorumFromRpcResult(50, { Number: 1, Masternodes: new Array(6).fill('0x1') } as any);
    expect(m.measured && m.value.quorum).toBe(5);
  });

  it('validatorSetForChain accepts chain-keyed counts only for the matching chain', () => {
    const counts = { chainId: 2030, active: 6, standby: 0, penalized: 0, epoch: 114, asOf: 'x' };
    expect(validatorSetForChain(2030, counts).measured).toBe(true);
    expect(validatorSetForChain(2031, counts).measured).toBe(false);
    expect(validatorSetForChain(2030, { ...counts, chainId: undefined }).measured).toBe(false);
  });

  it('collector upserts chain_id-keyed rows and prunes members that left the epoch', async () => {
    rpcCallForChain.mockResolvedValue(NET2030_MASTERNODES);
    expect(await collectChainMasternodeSnapshot(2030)).toBe(6);
    expect(rpcCallForChain).toHaveBeenCalledWith(2030, 'XDPoS_getMasternodesByNumber', ['latest'], { guarded: true });
    const [insertSql, vals] = mockQuery.mock.calls[0];
    expect(insertSql).toContain('ON CONFLICT (chain_id, address, epoch)');
    expect(vals.slice(0, 5)).toEqual([2030, NET2030_MASTERNODES.masternodes[0], 'active', 114, 102953]);
    const [delSql, delVals] = mockQuery.mock.calls[1];
    expect(delSql).toContain('DELETE FROM skynet.masternode_snapshots');
    expect(delVals).toEqual([2030, 114, NET2030_MASTERNODES.masternodes]);
  });

  it('never calls RPC for a chain without its own endpoint', async () => {
    chainSpecificRpcUrl.mockReturnValue(null);
    expect(await collectChainMasternodeSnapshot(2030)).toBe(0);
    expect(rpcCallForChain).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a failing chain poll is contained', async () => {
    rpcCallForChain.mockRejectedValue(new Error('boom'));
    await expect(collectAllChainMasternodeSnapshots()).resolves.toEqual({});
  });

  it('reads counts for one chain only (chain_id bound)', async () => {
    mockQuery.mockResolvedValueOnce({ active: '6', standby: '0', penalized: '0', epoch: 114, as_of: 't', addresses: ['0xa'] });
    const c = await getChainValidatorSetCounts(2030);
    expect(mockQuery.mock.calls[0][1]).toEqual([2030]);
    expect(c).toMatchObject({ chainId: 2030, active: 6, epoch: 114, addresses: ['0xa'] });
    mockQuery.mockResolvedValueOnce({ active: '0', standby: '0', penalized: '0', epoch: null, as_of: null, addresses: null });
    expect(await getChainValidatorSetCounts(2030)).toBeNull();
  });
});

describe('G2 fork registry', () => {
  it('2030 at head 102,953: active Amsterdam (50,400), nothing next', () => {
    const s = forkStatus(2030, 103_977)!;
    expect(s.active?.name).toBe('Amsterdam');
    expect(s.active?.block).toBe(50_400);
    expect(s.next).toBeNull();
    expect(s.amsterdamBlock).toBe(50_400);
  });
  it('2030 at block 6,500: active Prague (6,300), next Osaka (6,750)', () => {
    const s = forkStatus(2030, 6_500)!;
    expect(s.active?.name).toBe('Prague');
    expect(s.next?.name).toBe('Osaka');
    expect(s.next?.block).toBe(6_750);
  });
  it('unknown tip => no claim; unknown private chain => default profile (#1269); mainnet has no Amsterdam block', () => {
    expect(forkStatus(2030, null)).toMatchObject({ active: null, next: null });
    expect(forkStatus(999999, 1)).toMatchObject({ label: 'Default: latest private', amsterdamBlock: null });
    expect(forkStatus(50, 1)!.amsterdamBlock).toBeNull();
  });
});

describe('G3 BAL presence', () => {
  it('reads blockAccessListHash from the post-fork header and none from the pre-fork one', () => {
    expect(balFromHeader(NET2030_HEADER_POST_FORK)).toEqual({
      hasBal: true,
      balHash: NET2030_HEADER_POST_FORK.blockAccessListHash,
    });
    expect(balFromHeader(NET2030_HEADER_PRE_FORK)).toEqual({ hasBal: false, balHash: null });
    expect(balFromHeader({ blockAccessListHash: null })).toEqual({ hasBal: false, balHash: null });
    expect(balFromHeader({ blockAccessListHash: '0x12' }).hasBal).toBe(false);
    expect(balFromHeader(null).hasBal).toBe(false);
  });

  it('classifies by fork block: pre-fork is never "missing"', () => {
    expect(classifyBal(0xc4a0, 50_400, false)).toBe('pre-fork');
    expect(classifyBal(0x19229, 50_400, true)).toBe('present');
    expect(classifyBal(0x19229, 50_400, false)).toBe('missing');
    expect(classifyBal(50_400, 50_400, true)).toBe('present');
  });

  it('collector stores only blocks it could read and skips ones already stored', async () => {
    rpcCallForChain.mockImplementation(async (_c: number, method: string, params: unknown[]) => {
      if (method === 'eth_blockNumber') return '0x19229';
      if (params[0] === '0x19229') return NET2030_HEADER_POST_FORK;
      if (params[0] === '0x19228') return null; // not available yet
      return { number: params[0] }; // post-fork header without the field
    });
    mockQuery.mockResolvedValueOnce([{ block_number: '102951' }]); // already stored
    const stored = await collectBalPresence(2030, 4); // blocks 102950..102953
    expect(stored).toBe(2); // 102950 + 102953; 102951 known, 102952 (0x19228) unavailable
    const insert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO skynet.block_bal_presence'))!;
    expect(insert[1]).toEqual([2030, 102950, false, null, 2030, 102953, true, NET2030_HEADER_POST_FORK.blockAccessListHash]);
  });
});

describe('G4 version label', () => {
  it('uses build tag + commit from client_version', () => {
    expect(parseClientBuild(NET2030_CLIENT_VERSION)).toEqual({
      tag: 'v1.17.8-xdc.14',
      commit: 'eb5464a0',
      label: 'v1.17.8-xdc.14-eb5464a0',
    });
  });
  it('handles versions without a commit and missing input', () => {
    expect(parseClientBuild('XDC/v2.6.8-stable/linux-amd64/go1.21')).toMatchObject({ commit: null, label: 'v2.6.8-stable' });
    expect(parseClientBuild(null)).toBeNull();
    expect(parseClientBuild('')).toBeNull();
  });
});
