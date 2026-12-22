/**
 * GET /api/v1/chain/block returns the QC and the seal size on XDPoS V2 chains (5051).
 * RPC is mocked; the extraData is rebuilt in the shape seen on 5051.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/chains', () => ({
  hasRegistryEntry: (id: number) => [50, 5051].includes(id),
  isKnownChainId: async (id: number) => ((id: number) => [50, 5051].includes(id))(id),
  getChainConfig: (id: number) => ({ chainId: id, rpcEnvKey: '', explorerBaseUrl: null }),
}));
vi.mock('@/lib/rpc', () => ({ rpcCallForChain: vi.fn() }));

import { GET } from '@/app/api/v1/chain/block/route';
import { rpcCallForChain } from '@/lib/rpc';

const mockRpc = rpcCallForChain as ReturnType<typeof vi.fn>;
const req = (q: string) => new NextRequest(new URL(`http://localhost/api/v1/chain/block?${q}`));

const enc = (x: Uint8Array | any[]): number[] => {
  const lenBytes = (n: number) => { const o: number[] = []; while (n > 0) { o.unshift(n & 255); n = Math.floor(n / 256); } return o; };
  if (x instanceof Uint8Array) {
    if (x.length === 1 && x[0]! < 0x80) return [x[0]!];
    return x.length < 56 ? [0x80 + x.length, ...x] : [0xb7 + lenBytes(x.length).length, ...lenBytes(x.length), ...x];
  }
  const body = x.flatMap(enc);
  return body.length < 56 ? [0xc0 + body.length, ...body] : [0xf7 + lenBytes(body.length).length, ...lenBytes(body.length), ...body];
};
const be = (n: number) => Uint8Array.from(n.toString(16).padStart(4, '0').match(/../g)!.map((h) => parseInt(h, 16)));
const extra = (certifies: number, sigLen: number, sigs = 3) => {
  const qc = [[new Uint8Array(32).fill(7), be(certifies - 1), be(certifies)], Array.from({ length: sigs }, () => new Uint8Array(sigLen).fill(9)), be(1)];
  return '0x02' + Buffer.from(enc([be(certifies + 1), qc])).toString('hex');
};
const block = (extra: string, sealBytes: number | null) => ({
  hash: '0xabc', parentHash: '0xdef', timestamp: '0x65000002', miner: '0x1234', gasUsed: '0x0', gasLimit: '0x3938700',
  transactions: [], extraData: extra, ...(sealBytes === null ? {} : { validator: '0x' + 'ab'.repeat(sealBytes) }),
});

describe('GET /api/v1/chain/block: qc and seal', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const get = async (b: any) => {
    mockRpc.mockResolvedValueOnce(b).mockResolvedValueOnce({ timestamp: '0x65000000' });
    const res = await GET(req('chainId=5051&number=2701'));
    expect(res.status).toBe(200);
    return (await res.json()).data;
  };

  it('block 2701: hybrid QC (3 × 3,374 B, certifies 2700) and a 3,374 B hybrid seal', async () => {
    const d = await get(block(extra(2700, 3374), 3374));
    expect(d.qc).toEqual({ certifies: 2700, signatures: 3, sigBytes: 3374, kind: 'hybrid' });
    expect(d.sealBytes).toBe(3374);
    expect(d.sealKind).toBe('hybrid');
  });
  it('block 2700: classical QC (3 × 65 B) with a hybrid seal', async () => {
    const d = await get(block(extra(2699, 65), 3374));
    expect(d.qc).toMatchObject({ certifies: 2699, signatures: 3, sigBytes: 65, kind: 'ecdsa' });
    expect(d.sealKind).toBe('hybrid');
  });
  it('a 65 B seal is ecdsa, any other size is unknown', async () => {
    expect((await get(block(extra(10, 65), 65))).sealKind).toBe('ecdsa');
    expect((await get(block(extra(10, 65), 100))).sealKind).toBe('unknown');
  });
  it('a chain with neither returns null fields and keeps the existing ones', async () => {
    const d = await get(block('0xd883010a0b', null));
    expect(d.qc).toBeNull();
    expect(d.sealBytes).toBeNull();
    expect(d.sealKind).toBeNull();
    expect(d).toMatchObject({ number: 2701, hash: '0xabc', gap: 2, txCount: 0, gasLimit: 60_000_000 });
  });
});
