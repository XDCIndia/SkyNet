/**
 * Route tests for GET /api/v1/chain/block and GET /api/v1/chain/tx — issue #1217.
 *
 * RPC is mocked via vi.stubGlobal('fetch', …) to avoid real network calls.
 * The tests cover: happy path, 400 on unknown chainId, limit capping at 500.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Mock chains so we don't need the full registry in test env.
vi.mock('@/lib/chains', () => ({
  hasRegistryEntry: (id: number) => [50, 51, 2030].includes(id),
  isKnownChainId: async (id: number) => ((id: number) => [50, 51, 2030].includes(id))(id),
  getChainConfig: (id: number) => ({ chainId: id, rpcEnvKey: '', explorerBaseUrl: null }),
}));

// Mock rpcCallForChain so tests don't hit real RPC.
vi.mock('@/lib/rpc', () => ({
  rpcCallForChain: vi.fn(),
}));

import { GET as blockGET } from '@/app/api/v1/chain/block/route';
import { GET as txGET } from '@/app/api/v1/chain/tx/route';
import { rpcCallForChain } from '@/lib/rpc';

const mockRpc = rpcCallForChain as ReturnType<typeof vi.fn>;

function req(url: string) {
  return new NextRequest(new URL(url, 'http://localhost'));
}

// A minimal fake block with 20 039 tx hashes (net2030 block 106387 scenario).
function fakeBlock(txCount: number, ts = 1700000002) {
  return {
    hash: '0xabc',
    parentHash: '0xdef',
    timestamp: `0x${ts.toString(16)}`,
    miner: '0x1234',
    gasUsed: '0x989680',
    gasLimit: '0x989680',
    transactions: Array.from({ length: txCount }, (_, i) => `0x${'0'.repeat(63)}${(i % 16).toString(16)}`),
  };
}

const fakeParent = { timestamp: `0x${(1700000000).toString(16)}` };

describe('GET /api/v1/chain/block', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('returns 400 for unknown chainId', async () => {
    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=999999&number=1'));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('UNKNOWN_CHAIN_ID');
  });

  it('returns 400 for missing chainId', async () => {
    const res = await blockGET(req('http://localhost/api/v1/chain/block?number=1'));
    expect(res.status).toBe(400);
  });

  it('returns 400 for missing block number', async () => {
    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=2030'));
    expect(res.status).toBe(400);
  });

  it('returns block data with derived TPS for net2030 block 106387', async () => {
    mockRpc
      .mockResolvedValueOnce(fakeBlock(20039, 1700000002))  // eth_getBlockByNumber
      .mockResolvedValueOnce(fakeParent);                    // eth_getBlockByHash (parent)

    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=2030&number=106387'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.txCount).toBe(20039);
    expect(body.data.gap).toBe(2);
    // 20039 / 2 = 10019.5
    expect(body.data.derivedTps).toBeCloseTo(10019.5, 1);
  });

  it('caps limit at 500', async () => {
    mockRpc
      .mockResolvedValueOnce(fakeBlock(1000))
      .mockResolvedValueOnce(fakeParent);

    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=2030&number=1&limit=10000'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.txHashes.length).toBeLessThanOrEqual(500);
    expect(body.data.limit).toBe(500);
  });

  it('paginates with default limit 100', async () => {
    mockRpc
      .mockResolvedValueOnce(fakeBlock(200))
      .mockResolvedValueOnce(fakeParent);

    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=2030&number=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.txHashes.length).toBe(100);
    expect(body.data.txTotal).toBe(200);
  });

  it('returns 404 when RPC returns null block', async () => {
    mockRpc.mockResolvedValueOnce(null);
    const res = await blockGET(req('http://localhost/api/v1/chain/block?chainId=2030&number=9999999'));
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/chain/tx', () => {
  const validHash = '0x' + 'a'.repeat(64);

  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 400 for unknown chainId', async () => {
    const res = await txGET(req(`http://localhost/api/v1/chain/tx?chainId=999999&hash=${validHash}`));
    expect(res.status).toBe(400);
  });

  it('returns 400 for missing hash', async () => {
    const res = await txGET(req('http://localhost/api/v1/chain/tx?chainId=2030'));
    expect(res.status).toBe(400);
  });

  it('returns tx and receipt', async () => {
    mockRpc
      .mockResolvedValueOnce({ hash: validHash, from: '0xfrom', to: '0xto', value: '0x0', nonce: '0x1', gas: '0x5208', gasPrice: '0x1' })
      .mockResolvedValueOnce({ status: '0x1', gasUsed: '0x5208', blockNumber: '0x1', transactionIndex: '0x0' });

    const res = await txGET(req(`http://localhost/api/v1/chain/tx?chainId=2030&hash=${validHash}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.tx.from).toBe('0xfrom');
    expect(body.data.receipt.status).toBe('ok');
  });
});
