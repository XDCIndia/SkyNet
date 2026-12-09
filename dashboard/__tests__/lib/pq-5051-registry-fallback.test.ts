import { afterEach, describe, expect, it, vi } from 'vitest';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { recordSlot } from '@/lib/pq-key-registry';
import { getPqStatus, measureRegistry } from '@/lib/pq-status';

const DECL = PQ_DECLARATIONS[5051]!;
const KR = DECL.keyRegistry!;
const V = ['0xd3d9bb00acea28df04634a5dfe3bf22b7daee928', '0x4a69c0b6907d7c55bdef72b534a185152eab06cf', '0xb6ce445e55423cf39f7434a5a2035d3880928bed', '0xe212c5f178dbb510e2cdf41335e3e4ae7f3da00e'];
const LIST = '0x' + V.map((a) => a.slice(2)).join('');
const HDR = '0x' + ((2n << 128n) | (0n << 64n)).toString(16).padStart(64, '0'); // alg 2, valid from epoch 0, no end
const ZERO = '0x' + '0'.repeat(64);

/** A chain whose epoch-switch headers carry a validator list only at the listed block numbers. */
function mockChain(head: number, listedAt: number[]) {
  const headers: number[] = [];
  const fn = vi.fn(async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    const one = (m: any) => {
      if (m.method === 'eth_getBlockByNumber') {
        const n = m.params[0] === 'latest' ? head : parseInt(m.params[0], 16);
        if (n % 900 === 0) headers.push(n);
        return { id: m.id, result: { number: '0x' + n.toString(16), transactions: [], extraData: '0x02c0', validator: '0x' + 'ab'.repeat(3374), validators: listedAt.includes(n) ? LIST : '0x' } };
      }
      if (m.method === 'eth_getStorageAt') return { id: m.id, result: V.some((v) => [0, 1, 2].some((r) => recordSlot(v, r, 0) === m.params[1])) ? HDR : ZERO };
      if (m.method === 'eth_call') return { id: m.id, result: ZERO };
      return { id: m.id, error: 'x' };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  });
  vi.stubGlobal('fetch', fn);
  return headers;
}

describe('measureRegistry: validator list in the epoch-switch headers', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('newest header lists validators: reads only the two newest epoch-switch headers, no fallback note', async () => {
    const headers = mockChain(15_259, [14_400]);
    const m = await measureRegistry('http://a.test', KR, 15_259);
    expect(m.validators).toBe(4);
    expect(m.covered).toBe(4);
    expect(m.validatorsFromBlock).toBeUndefined();
    expect(headers).toEqual([14_400, 13_500]);
  });

  it('newest two headers are empty (5051 after the node upgrade): uses the latest header that lists them and says which', async () => {
    const headers = mockChain(15_259, [12_600, 11_700]);
    const m = await measureRegistry('http://b.test', KR, 15_259);
    expect(m.validators).toBe(4);
    expect(m.covered).toBe(4);
    expect(m.validatorsFromBlock).toBe(12_600);
    expect(headers.slice(0, 2)).toEqual([14_400, 13_500]);
    expect(headers).toContain(12_600);
  });

  it('remembers the list for the epoch: a second read does not fetch the headers again', async () => {
    const headers = mockChain(15_259, [12_600]);
    await measureRegistry('http://c.test', KR, 15_259);
    const before = headers.length;
    const m = await measureRegistry('http://c.test', KR, 15_262);
    expect(headers.length).toBe(before);
    expect(m.validatorsFromBlock).toBe(12_600);
    const next = await measureRegistry('http://c.test', KR, 15_400); // 15,300 is a new epoch: look again
    expect(headers.length).toBeGreaterThan(before);
    expect(next.validators).toBe(4);
  });

  it('gives up after the look-back window with a clear error', async () => {
    mockChain(15_259, [900]); // 14,400 - 10 × 900 = 5,400: out of reach
    await expect(measureRegistry('http://d.test', KR, 15_259)).rejects.toThrow('no validator set in the epoch-switch headers checked');
  });

  it('never asks for a negative block near genesis', async () => {
    const headers = mockChain(1_000, []);
    await expect(measureRegistry('http://e.test', KR, 1_000)).rejects.toThrow();
    expect(headers.every((n) => n >= 0)).toBe(true);
  });
});

describe('getPqStatus 5051: validator_keys survives empty epoch-switch headers', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('stays measured and notes where the list came from', async () => {
    vi.stubEnv('XDC_QNET5051_RPC_URL', 'http://f.test');
    mockChain(15_259, [12_600]);
    const r = await getPqStatus(5051, new Date('2032-01-01T00:00:00Z'));
    const v = r.rows.find((x) => x.layer === 'validator_keys')!;
    expect(r.errors.filter((e) => e.startsWith('registry'))).toEqual([]);
    expect(v.evidence.source).toBe('measured');
    expect(v.evidence.value).toContain('validator list from epoch-switch block 12,600');
  });
});

describe('forkSpec for a chain with no beacon', () => {
  it('5051 shows its declared activation blocks, labelled declared', async () => {
    const { buildPqStatus } = await import('@/lib/pq-status');
    const r = buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el: null });
    expect(r.forkSpecSource).toBe('declared');
    expect(r.forkSpec).toEqual(expect.objectContaining({ PQ_PRECOMPILE_BLOCK: '1801', PQ_SEAL_HYBRID_BLOCK: '2700', PQ_QC_HYBRID_BLOCK: '2701' }));
  });
  it('agrees with the scheduled blocks of the layer declarations (drift guard)', () => {
    const f = DECL.forkSpec!;
    expect(Number(f.PQ_PRECOMPILE_BLOCK)).toBe(DECL.layers.contract_verifiers!.scheduledAtBlock);
    expect(Number(f.PQ_SEAL_HYBRID_BLOCK)).toBe(DECL.layers.block_signature!.scheduledAtBlock);
    expect(Number(f.PQ_QC_HYBRID_BLOCK)).toBe(DECL.layers.attestation_aggregation!.scheduledAtBlock);
    expect(Number(f.EPOCH_LENGTH)).toBe(DECL.keyRegistry!.epochLength);
  });
  it('a chain with no declaration has none', async () => {
    const { buildPqStatus } = await import('@/lib/pq-status');
    const r = buildPqStatus({ chainId: 20199, decl: PQ_DECLARATIONS[20199], beacon: null, el: null });
    expect(r.forkSpecSource).toBeNull();
    expect(r.forkSpec).toEqual({});
  });
});
