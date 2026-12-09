import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/chain-indexer', () => ({ queryChainBlocks: vi.fn() }));
import { queryChainBlocks } from '@/lib/chain-indexer';
import { fetchBeaconBlockSize } from '@/lib/beacon-size';
import { GET } from '@/app/api/v1/chain/blocks/route';
import { decodeExtraData, gasPct, blockBlobCount } from '@/lib/block-view';

const ssz = (n: number) => new Response(new Uint8Array(n), { status: 200 });

describe('fetchBeaconBlockSize', () => {
  it('returns the SSZ byte length and requests octet-stream', async () => {
    const f = vi.fn().mockResolvedValue(ssz(214703));
    expect(await fetchBeaconBlockSize('http://b:1/', 1228, f as any)).toBe(214703);
    expect(f.mock.calls[0][0]).toBe('http://b:1/eth/v2/beacon/blocks/1228');
    expect(f.mock.calls[0][1].headers.Accept).toBe('application/octet-stream');
  });
  it('returns null on 404 (missed slot) and on network error', async () => {
    expect(await fetchBeaconBlockSize('http://b', 5, vi.fn().mockResolvedValue(new Response('', { status: 404 })) as any)).toBeNull();
    expect(await fetchBeaconBlockSize('http://b', 5, vi.fn().mockRejectedValue(new Error('x')) as any)).toBeNull();
  });
});

describe('helpers', () => {
  it('decodes printable extraData, rejects binary', () => {
    expect(decodeExtraData('0x4c6967687468')).toBe('Lighth');
    expect(decodeExtraData('0x0001ff02')).toBeNull();
    expect(decodeExtraData('0x')).toBeNull();
  });
  it('gas pct', () => expect(gasPct('50', '200')).toBe('25.0%'));
  it('blob count sums versioned hashes; null pre-Cancun', () => {
    expect(blockBlobCount({ blobGasUsed: '0x40000', transactions: [{ blobVersionedHashes: ['a', 'b'] }, {}] })).toBe(2);
    expect(blockBlobCount({ transactions: [] })).toBeNull();
  });
});

describe('GET /api/v1/chain/blocks', () => {
  const req = (q: string) => new NextRequest(new URL(`http://localhost/api/v1/chain/blocks${q}`));
  it('400 on bad/unknown chainId', async () => {
    expect((await GET(req(''))).status).toBe(400);
    expect((await GET(req('?chainId=999999999'))).status).toBe(400);
  });
  it('shapes rows, nulls stay null, limit capped at 500', async () => {
    (queryChainBlocks as any).mockResolvedValue({
      storageReady: true,
      rows: [{ number: '1091', hash: '0xh', timestamp: null, miner: null, tx_count: 3, gas_used: '10', gas_limit: '100',
        blob_count: 2, extra_data: '0x41', slot: '1090', size_bytes: 44676, cl_size_bytes: null }],
    });
    const res = await GET(req('?chainId=708091750&limit=9999'));
    expect(queryChainBlocks).toHaveBeenCalledWith(708091750, 500);
    const { data } = await res.json();
    expect(data.beaconConfigured).toBe(false);
    expect(data.blocks[0]).toMatchObject({ number: 1091, slot: 1090, elSizeBytes: 44676, clSizeBytes: null, blobCount: 2 });
  });
});
