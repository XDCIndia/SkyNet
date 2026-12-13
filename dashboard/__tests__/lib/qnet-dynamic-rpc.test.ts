import { describe, it, expect } from 'vitest';
import { dynamicRpcUrl } from '@/lib/chains';
import { rpcUrlForChain } from '@/lib/contract-watches';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { defaultIndexedChainIds } from '@/lib/chain-indexer';

describe('QNet dynamic RPC (https://<id>.xone.sh)', () => {
  it('only for QNet chain ids 5051-5099', () => {
    expect(dynamicRpcUrl(5052)).toBe('https://5052.xone.sh');
    expect(dynamicRpcUrl(5099)).toBe('https://5099.xone.sh');
    expect(dynamicRpcUrl(50)).toBeNull();
    expect(dynamicRpcUrl(5100)).toBeNull();
  });
  it('is used when a QNet chain has no configured RPC', () => {
    expect(rpcUrlForChain(5052)).toBe('https://5052.xone.sh');
    expect(chainSpecificRpcUrl(5077)).toBe('https://5077.xone.sh');
  });
  it('the indexer adds reporting QNet chains to the favourites', async () => {
    const ids = await defaultIndexedChainIds(async () => ({ rows: [{ chain_id: 5061 }] }));
    expect(ids).toContain(5061);
    expect(ids).toContain(50);
    const fallback = await defaultIndexedChainIds(async () => { throw new Error('db down'); });
    expect(fallback).toContain(50);
  });
});
