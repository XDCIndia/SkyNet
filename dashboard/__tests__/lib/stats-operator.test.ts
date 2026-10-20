/**
 * #1207 — per-node validator role, txpool summary, seated coverage,
 * standby from the Validator-contract candidate list, and the queued /
 * lastSeen payload fields. Fixtures captured read-only from net2030.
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
  validatorRole,
  txpoolSummary,
  seatedCoverage,
  lastSealedBy,
  nodeTableRole,
  unmonitoredMasternodes,
  NODE_ROLE_RANK,
} from '@/lib/stats-operator';
import { parseMasternodesSnapshot, collectChainMasternodeSnapshot } from '@/lib/chain-masternode-snapshot';
import { decodeAddressArray } from '@/lib/treasury-watch';
import { buildNodesMessageData } from '@/lib/stats-payload';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { ValidatorSetCounts } from '@/lib/xdpos-panel';
import { NET2030_MASTERNODES, NET2030_GET_CANDIDATES_RESULT } from '../fixtures/net2030-rpc';

const SEATED = NET2030_MASTERNODES.masternodes;
const STANDBY = [
  '0x360b9a4f3cdb21d91c04af5b81d1051b2b1a6462',
  '0x81ddad55001a5cf95ddad46c732dafb14c9bfa8d',
  '0xd12283bec88d846f447bcb2a5ea3979d4482b6e5',
];
const SET: ValidatorSetCounts = {
  chainId: 2030, active: 6, standby: 3, penalized: 0, epoch: 117, asOf: 't', addresses: SEATED, standbyAddresses: STANDBY,
};

const node = (p: Partial<StatsNode>): StatsNode => ({
  name: 'n', chainId: 2030, network: null, ip: null, coinbase: null, clientType: null, clientVersion: null,
  blockNumber: null, blockHash: null, peers: null, pending: null, gasPrice: null, latencyMs: null,
  active: true, syncing: false, mining: null, uptimePercent: null, propagationMs: null, lastCommitted: null,
  lat: null, lng: null, country: null, ...p,
});

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue([]);
  rpcCallForChain.mockReset();
  chainSpecificRpcUrl.mockReturnValue('http://167.235.13.113:8530');
});

describe('validatorRole', () => {
  it('labels seated / standby / not-a-masternode from the node\'s own coinbase', () => {
    expect(validatorRole(SEATED[0], SET)).toBe('seated');
    expect(validatorRole(SEATED[0]!.toUpperCase().replace('0X', 'xdc'), SET)).toBe('seated');
    expect(validatorRole(STANDBY[1], SET)).toBe('standby');
    expect(validatorRole('0x' + '12'.repeat(20), SET)).toBe('not_masternode');
    expect(validatorRole('0x' + '0'.repeat(40), SET)).toBe('not_masternode');
  });

  it('never claims not-a-masternode when no standby list is known, and is unmeasured without data', () => {
    expect(validatorRole('0x' + '12'.repeat(20), { ...SET, standbyAddresses: [] })).toBe('not_seated');
    expect(validatorRole(null, SET)).toBe('unmeasured');
    expect(validatorRole(SEATED[0], null)).toBe('unmeasured');
    expect(validatorRole(SEATED[0], { ...SET, addresses: [] })).toBe('unmeasured');
  });
});

describe('nodeTableRole / unmonitoredMasternodes (#1213)', () => {
  it('uses the validator set when measured, observed producers as the fallback, else unmeasured', () => {
    const producers = new Set([SEATED[0]!, '0x' + 'ab'.repeat(20)]);
    expect(nodeTableRole(SEATED[0], SET, producers)).toBe('seated');
    expect(nodeTableRole('0x' + 'ab'.repeat(20), SET, producers)).toBe('not_masternode');
    expect(nodeTableRole('0x' + 'ab'.repeat(20), null, producers)).toBe('producer');
    expect(nodeTableRole('0x' + 'cd'.repeat(20), null, producers)).toBe('unmeasured');
    expect(nodeTableRole('0x' + '0'.repeat(40), null, new Set(['0x' + '0'.repeat(40)]))).toBe('unmeasured');
    expect(nodeTableRole(null, null, null)).toBe('unmeasured');
  });

  it('ranks masternodes first: seated < standby < producer < full node < unmeasured', () => {
    expect(NODE_ROLE_RANK.seated).toBeLessThan(NODE_ROLE_RANK.standby);
    expect(NODE_ROLE_RANK.standby).toBeLessThan(NODE_ROLE_RANK.producer);
    expect(NODE_ROLE_RANK.producer).toBeLessThan(NODE_ROLE_RANK.not_masternode);
    expect(NODE_ROLE_RANK.not_seated).toBe(NODE_ROLE_RANK.not_masternode);
    expect(NODE_ROLE_RANK.not_masternode).toBeLessThan(NODE_ROLE_RANK.unmeasured);
  });

  it('lists seated then standby addresses no node reports; an offline node still counts as monitored', () => {
    const nodes = [
      { coinbase: SEATED[0]!.toUpperCase().replace('0X', 'xdc'), active: false },
      { coinbase: STANDBY[0], active: true },
    ] as StatsNode[];
    const out = unmonitoredMasternodes(SET, nodes);
    expect(out.map((u) => u.role)).toEqual([...SEATED.slice(1).map(() => 'seated'), ...STANDBY.slice(1).map(() => 'standby')]);
    expect(out.map((u) => u.address)).toEqual([...SEATED.slice(1), ...STANDBY.slice(1)]);
    expect(unmonitoredMasternodes(null, nodes)).toEqual([]);
  });
});

describe('txpoolSummary', () => {
  it('max/median over live reporters only; unreported is not 0', () => {
    const s = txpoolSummary([
      node({ pending: 0 }), node({ pending: 607, queued: 4 }), node({ pending: 6 }),
      node({ pending: null }), node({ pending: 9999, active: false }),
    ]);
    expect(s).toEqual({ nodes: 4, pendingReporting: 3, pendingMax: 607, pendingMedian: 6, queuedReporting: 1, queuedMax: 4 });
    expect(txpoolSummary([node({})])).toMatchObject({ pendingMax: null, pendingMedian: null, queuedMax: null });
  });
});

describe('seatedCoverage / lastSealedBy', () => {
  const producers = [{ miner: SEATED[0]!, blocks: 760, lastBlockNumber: 105525, lastBlockTs: '2026-10-20T12:45:01.000Z' }];
  it('maps each seated address to the live nodes reporting it and its last sealed block', () => {
    const rows = seatedCoverage(SET, [node({ name: 'a', coinbase: SEATED[0] }), node({ name: 'b', coinbase: SEATED[0], active: false })], producers)!;
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({ address: SEATED[0], nodeNames: ['a'], lastBlockNumber: 105525, lastBlockTs: '2026-10-20T12:45:01.000Z', blocksInWindow: 760 });
    expect(rows[1]).toMatchObject({ nodeNames: [], lastBlockNumber: null, blocksInWindow: 0 });
    expect(seatedCoverage(SET, [], null)![0]!.blocksInWindow).toBeNull();
    expect(seatedCoverage(null, [], producers)).toBeNull();
  });
  it('lastSealedBy needs the node\'s own coinbase', () => {
    expect(lastSealedBy(SEATED[0], producers)).toEqual({ number: 105525, ts: '2026-10-20T12:45:01.000Z' });
    expect(lastSealedBy(null, producers)).toBeNull();
    expect(lastSealedBy(SEATED[1], producers)).toBeNull();
  });
});

describe('standby from Validator-contract candidates (net2030 has no Standbynodes)', () => {
  it('decodes getCandidates and keeps non-seated, non-zero candidates as standby', () => {
    const candidates = decodeAddressArray(NET2030_GET_CANDIDATES_RESULT)!;
    expect(candidates).toHaveLength(10);
    const snap = parseMasternodesSnapshot(2030, NET2030_MASTERNODES, candidates)!;
    expect(snap.rows.filter((r) => r.status === 'active').map((r) => r.address)).toEqual(SEATED);
    expect(snap.rows.filter((r) => r.status === 'standby').map((r) => r.address).sort()).toEqual([...STANDBY].sort());
  });

  it('ignores candidates when the response carries its own Standbynodes', () => {
    const a = '0x' + 'aa'.repeat(20);
    const snap = parseMasternodesSnapshot(51, { Number: 1, Masternodes: [a], Standbynodes: [] }, STANDBY)!;
    expect(snap.rows).toEqual([{ address: a, status: 'active' }]);
  });

  it('collector reads candidates over eth_call and writes standby rows; a failed call leaves standby unmeasured', async () => {
    rpcCallForChain.mockImplementation(async (_c: number, method: string) =>
      method === 'eth_call' ? NET2030_GET_CANDIDATES_RESULT : NET2030_MASTERNODES);
    expect(await collectChainMasternodeSnapshot(2030)).toBe(9);
    expect(rpcCallForChain).toHaveBeenCalledWith(
      2030, 'eth_call', [{ to: '0x0000000000000000000000000000000000000088', data: '0x06a49fce' }, 'latest'], { guarded: true });

    mockQuery.mockClear();
    rpcCallForChain.mockImplementation(async (_c: number, method: string) => {
      if (method === 'eth_call') throw new Error('not allowed');
      return NET2030_MASTERNODES;
    });
    expect(await collectChainMasternodeSnapshot(2030)).toBe(6);
  });
});

describe('stats payload txpool fields', () => {
  it('maps tx_pool_queued and last_seen; missing values stay null', () => {
    const { nodes } = buildNodesMessageData(
      [
        { name: 'a', chain_id: 2030, pending_tx: 3, tx_pool_queued: 2, last_seen: '2026-10-20T12:00:00Z' },
        { name: 'b', chain_id: 2030, pending_tx: null },
      ],
      [],
    );
    expect(nodes[0]).toMatchObject({ pending: 3, queued: 2, lastSeen: '2026-10-20T12:00:00.000Z' });
    expect(nodes[1]).toMatchObject({ pending: null, queued: null, lastSeen: null });
  });
});
