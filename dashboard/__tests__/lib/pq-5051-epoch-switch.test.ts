import { afterEach, describe, expect, it, vi } from 'vitest';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { recordSlot } from '@/lib/pq-key-registry';
import { isEpochSwitchByRound, parseV2Rounds } from '@/lib/qc-extra-data';
import { buildPqStatus, getPqStatus, measureRegistry } from '@/lib/pq-status';
import { v2Extra } from '../helpers/xdpos-v2-extra';

// rpc_tls is read from the probe store, not the RPC: no database in these tests.
vi.mock('@/lib/pq-layer-store', () => ({ latestProbes: vi.fn(async () => []) }));

const DECL = PQ_DECLARATIONS[5051]!;
const KR = DECL.keyRegistry!;
const V = ['0xd3d9bb00acea28df04634a5dfe3bf22b7daee928', '0x4a69c0b6907d7c55bdef72b534a185152eab06cf', '0xb6ce445e55423cf39f7434a5a2035d3880928bed', '0xe212c5f178dbb510e2cdf41335e3e4ae7f3da00e'];
const LIST = '0x' + V.map((a) => a.slice(2)).join('');
const word = (validFrom: bigint, validTo: bigint) => '0x' + ((2n << 128n) | (validFrom << 64n) | validTo).toString(16).padStart(64, '0');
const ZERO = '0x' + '0'.repeat(64);

/**
 * Round per block on 5051 this morning: block - round was 900 up to the restarts, then timed-out rounds made it
 * 890 and later 874. Real switches: 12,600 (round 11,700), 13,490 (12,600), 14,374 (13,500), 15,274 (14,400).
 */
const roundOf = (n: number) => (n <= 13_000 ? n - 900 : n <= 14_000 ? n - 890 : n - 874);
const switchAt = (n: number) => isEpochSwitchByRound({ round: roundOf(n), qcRound: roundOf(n - 1) }, 900);

function mockChain(opts: { roundOf?: (n: number) => number; emptyAt?: number[]; noRounds?: boolean; key?: string } = {}) {
  const ro = opts.roundOf ?? roundOf;
  const isSwitch = (n: number) => isEpochSwitchByRound({ round: ro(n), qcRound: ro(n - 1) }, 900);
  const headers: number[] = [];
  const fn = vi.fn(async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    const one = (m: any) => {
      if (m.method === 'eth_getBlockByNumber') {
        const n = parseInt(m.params[0], 16);
        headers.push(n);
        return { id: m.id, result: {
          number: '0x' + n.toString(16), transactions: [], validator: '0x' + 'ab'.repeat(3374),
          extraData: opts.noRounds ? '0x02c0' : v2Extra(ro(n), ro(n - 1), n - 1, 3374),
          validators: isSwitch(n) && !opts.emptyAt?.includes(n) ? LIST : '0x',
        } };
      }
      if (m.method === 'eth_getStorageAt') return { id: m.id, result: V.some((v) => [0, 1, 2].some((r) => recordSlot(v, r, 0) === m.params[1])) ? (opts.key ?? word(0n, 0n)) : ZERO };
      if (m.method === 'eth_blockNumber') return { id: m.id, result: '0x0' };
      if (m.method === 'eth_call') return { id: m.id, result: ZERO };
      return { id: m.id, error: 'x' };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  });
  vi.stubGlobal('fetch', fn);
  return headers;
}

describe('epoch switch by round (XDPoS V2)', () => {
  it('reads the header round and the QC round from extraData', () => {
    expect(parseV2Rounds(v2Extra(14_400, 14_399, 15_273, 3374))).toEqual({ round: 14_400, qcRound: 14_399 });
    expect(parseV2Rounds('0x02c0')).toBeNull();
    expect(parseV2Rounds('0x01c0')).toBeNull();
    expect(parseV2Rounds(null)).toBeNull();
  });
  it('the model matches 5051: switches at 12,600, 13,490, 14,374 and 15,274', () => {
    const switches = Array.from({ length: 4_000 }, (_, i) => 12_000 + i).filter(switchAt);
    expect(switches).toEqual([12_600, 13_490, 14_374, 15_274]);
  });
  it('a switch at a non-multiple of 900 after timeouts is a switch', () => {
    expect(isEpochSwitchByRound({ round: 14_400, qcRound: 14_399 }, 900)).toBe(true);
    // A timeout across the boundary: the parent is round 12,598, this block round 12,601.
    expect(isEpochSwitchByRound({ round: 12_601, qcRound: 12_598 }, 900)).toBe(true);
  });
  it('an ordinary block at a multiple of 900 is not a switch (15,300 is round 14,426)', () => {
    expect(isEpochSwitchByRound({ round: 14_426, qcRound: 14_425 }, 900)).toBe(false);
    expect(switchAt(13_500)).toBe(false);
    expect(switchAt(14_400)).toBe(false);
    expect(switchAt(15_300)).toBe(false);
  });
});

describe('measureRegistry finds the epoch switch by round', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('head 15,640: validators from block 15,274 (start round 14,400), never from 15,300', async () => {
    const headers = mockChain();
    const m = await measureRegistry('http://a.test', KR, 15_640);
    expect(m.validatorsFromBlock).toBe(15_274);
    expect(m.epochStartRound).toBe(14_400);
    expect(m.validators).toBe(4);
    expect(m.covered).toBe(4);
    expect(headers.length).toBeLessThanOrEqual(12); // one header at head-2 plus a binary search
  });

  it('just past an ordinary multiple of 900 (head 15,302): still the switch at 15,274', async () => {
    mockChain();
    expect((await measureRegistry('http://b.test', KR, 15_302)).validatorsFromBlock).toBe(15_274);
  });

  it('reading at the switch block itself needs no search', async () => {
    const headers = mockChain();
    const m = await measureRegistry('http://c.test', KR, 15_276); // reads at 15,274
    expect(m.validatorsFromBlock).toBe(15_274);
    expect(headers).toEqual([15_274]);
  });

  it('a switch where timed-out rounds skip the start round itself (12,598 -> 12,601)', async () => {
    const ro = (n: number) => (n <= 13_498 ? n - 900 : n - 898);
    mockChain({ roundOf: ro });
    const m = await measureRegistry('http://t.test', KR, 13_600);
    expect(m.validatorsFromBlock).toBe(13_499);
    expect(m.epochStartRound).toBe(12_600);
  });

  it('remembers the list per epoch start round and looks again in the next epoch', async () => {
    const headers = mockChain();
    await measureRegistry('http://d.test', KR, 15_640);
    const before = headers.length;
    const m = await measureRegistry('http://d.test', KR, 15_700);
    expect(headers.length).toBe(before + 1); // only the header at head-2
    expect(m.validatorsFromBlock).toBe(15_274);
    const next = await measureRegistry('http://d.test', KR, 16_200); // round 15,324: next epoch, switch at 16,174
    expect(next.validatorsFromBlock).toBe(16_174);
    expect(next.epochStartRound).toBe(15_300);
  });

  it('a switch header with no validator list is an error, not an empty set', async () => {
    mockChain({ emptyAt: [15_274] });
    await expect(measureRegistry('http://e.test', KR, 15_640)).rejects.toThrow('epoch-switch block 15274 (start round 14400) has no validator list');
  });

  it('a header without an XDPoS V2 round is an error (no guessing by block number)', async () => {
    mockChain({ noRounds: true });
    await expect(measureRegistry('http://f.test', KR, 15_640)).rejects.toThrow('no XDPoS V2 round');
  });

  it('key validity epoch is the switch block number / 900 (15,274 -> 16, 16,174 -> 17)', async () => {
    mockChain();
    expect((await measureRegistry('http://g1.test', KR, 15_640)).epoch).toBe(16);
    expect((await measureRegistry('http://g2.test', KR, 16_200)).epoch).toBe(17);
  });

  it('validity uses the block-based epoch where it differs from the round-based one (switch 12,600 = round 11,700: 14, not 13)', async () => {
    // Before the timeouts block - round was exactly 900, so the switch block's index runs one ahead of round / 900.
    const opened = mockChain({ key: word(14n, 0n) }); // keys valid from epoch 14
    const m = await measureRegistry('http://g3.test', KR, 12_700);
    expect(m.validatorsFromBlock).toBe(12_600);
    expect(m.epochStartRound).toBe(11_700); // round-based epoch would be 13
    expect(m.epoch).toBe(14);
    expect(m.covered).toBe(4); // round-based (13) would read every key as not yet valid
    expect(opened.length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
    mockChain({ key: word(0n, 14n) }); // keys valid until epoch 14 (exclusive): expired by the block-based index
    const e = await measureRegistry('http://g4.test', KR, 12_700);
    expect(e.epoch).toBe(14);
    expect(e.covered).toBe(0);
  });
});

describe('getPqStatus 5051: validator_keys evidence', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('says the switch was found by round', async () => {
    vi.stubEnv('XDC_QNET5051_RPC_URL', 'http://h.test');
    mockChain();
    const fn = globalThis.fetch as any;
    vi.stubGlobal('fetch', vi.fn(async (u: string, init: any) => {
      const body = JSON.parse(init.body);
      if (!Array.isArray(body) && body.params?.[0] === 'latest') return fn(u, { ...init, body: JSON.stringify({ ...body, params: ['0x' + (15_640).toString(16), true] }) });
      return fn(u, init);
    }));
    const r = await getPqStatus(5051, new Date('2032-01-01T00:00:00Z'));
    const v = r.rows.find((x) => x.layer === 'validator_keys')!;
    expect(r.errors.filter((e) => e.startsWith('registry'))).toEqual([]);
    expect(v.status).toBe('PQ');
    expect(v.evidence.source).toBe('measured');
    expect(v.evidence.value).toContain('validator list from epoch-switch block 15,274 (epoch switch found by round, start round 14,400)');
    expect(v.evidence.value).not.toMatch(/carry no list/);
    expect(v.evidence.origin).toContain('key epoch 16 = switch block 15,274 / 900');
  });
});

describe('forkSpec for a chain with no beacon', () => {
  it('5051 shows its declared activation blocks, labelled declared', () => {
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
  it('a chain with no declaration has none', () => {
    const r = buildPqStatus({ chainId: 20199, decl: PQ_DECLARATIONS[20199], beacon: null, el: null });
    expect(r.forkSpecSource).toBeNull();
    expect(r.forkSpec).toEqual({});
  });
});
