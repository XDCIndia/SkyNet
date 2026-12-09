import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeHeader, parseValidators, recordSlot, summarizeRegistry, validIn } from '@/lib/pq-key-registry';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { buildPqStatus, getPqStatus } from '@/lib/pq-status';
import { v2Extra } from '../helpers/xdpos-v2-extra';

// rpc_tls is read from the probe store, not the RPC: no database in these tests, so no stored probe.
vi.mock('@/lib/pq-layer-store', () => ({ latestProbes: vi.fn(async () => []) }));

const KR = PQ_DECLARATIONS[5051]!.keyRegistry!;
const V = ['0xd3d9bb00acea28df04634a5dfe3bf22b7daee928', '0x4a69c0b6907d7c55bdef72b534a185152eab06cf', '0xb6ce445e55423cf39f7434a5a2035d3880928bed', '0xe212c5f178dbb510e2cdf41335e3e4ae7f3da00e'];
// header word: alg 2, valid_from_epoch 3, valid_to 0
const HDR = '0x' + ((2n << 128n) | (3n << 64n)).toString(16).padStart(64, '0');
const ZERO = '0x' + '0'.repeat(64);

describe('pq-key-registry', () => {
  it('slot maths matches keccak256(keccak256(validator ‖ role) ‖ k) (vectors from the registry layout, cross-checked with openssl)', () => {
    expect(recordSlot(V[0]!, 0, 0)).toBe('0x928831712c841eb07b8a6f8c14e436a93931c557f0bc6c7e8f51fc54190f9c6e');
    expect(recordSlot(V[0]!, 3, 0)).toBe('0xfcf863e84ac6b4ebe6864b7827aa0fd22cef75332b16da9c3bf2f7c6ef47f255');
    expect(recordSlot(V[0]!, 2, 1)).toBe('0x73e6b624e4b2bc5a5015edf32a062c0eeee106227564db1ad33e96e1b6b635e2');
  });
  it('decodes the header word and its validity window', () => {
    const r = decodeHeader(HDR)!;
    expect(r).toEqual({ alg: 2, validFrom: 3n, validTo: 0n });
    expect(decodeHeader(ZERO)).toBeNull();
    expect(decodeHeader('nope')).toBeNull();
    expect(validIn(r, 2)).toBe(false);
    expect(validIn(r, 3)).toBe(true);
    expect(validIn({ ...r, validTo: 5n }, 5)).toBe(false);
  });
  it('parses the validator list from a header', () => {
    expect(parseValidators('0x' + V.map((a) => a.slice(2)).join(''))).toEqual(V);
    expect(parseValidators('0x')).toEqual([]);
    expect(parseValidators('0x1234')).toEqual([]);
  });
  const rec = (on: boolean) => [[on ? decodeHeader(HDR) : null, null]];
  it('counts keys per role and flags coverage', () => {
    const all = V.map(() => [rec(true)[0]!, rec(true)[0]!, rec(true)[0]!, rec(false)[0]!]);
    const m = summarizeRegistry(KR, 12_000, 4, all);
    expect(m).toMatchObject({ epoch: 13, validators: 4, total: 12, covered: 4, perRole: { Seal: 4, Vote: 4, Timeout: 4, SignTx: 0 }, byAlg: { 2: 12 } });
    const partial = summarizeRegistry(KR, 12_000, 4, all.map((v, i) => (i === 0 ? [v[0]!, v[1]!, [null, null], v[3]!] : v)));
    expect(partial).toMatchObject({ total: 11, covered: 3 });
    const early = summarizeRegistry(KR, 2_000, 4, all); // epoch 2 < valid_from 3
    expect(early.total).toBe(0);
  });
});

const NOW = new Date('2026-12-09T01:00:00Z');
const rowOf = (r: { rows: { layer: string }[] }, l: string) => r.rows.find((x) => x.layer === l) as any;

describe('validator_keys row', () => {
  const reg = (total: number, covered: number) => ({ blockNumber: 12_000, epoch: 13, validators: 4, perRole: { Seal: total / 3, Vote: total / 3, Timeout: total / 3, SignTx: 0 }, byAlg: total ? { 2: total } : {}, total, covered, required: KR.requiredRoles });
  const run = (registry: any) => buildPqStatus({ chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null, el: null, registry, now: NOW });
  it('12 ML-DSA-65 keys over 4 validators, all required roles covered → PQ, measured, per-role counts', () => {
    const r = rowOf(run(reg(12, 4)), 'validator_keys');
    expect(r.status).toBe('PQ');
    expect(r.scheme).toBe('ML-DSA-65');
    expect(r.evidence.source).toBe('measured');
    expect(r.evidence.value).toBe('12 registered PQ keys for 4 validators (Seal 4, Vote 4, Timeout 4, SignTx 0); 4/4 hold Seal + Vote + Timeout');
    expect(r.evidence.origin).toContain('eth_getStorageAt registry 0x0000000000000000000000000000000000005051');
  });
  it('partial coverage is not claimed as PQ; empty registry after genesis is a mismatch', () => {
    expect(rowOf(run(reg(9, 3)), 'validator_keys').status).toBe('Unknown');
    const none = rowOf(run(reg(0, 0)), 'validator_keys');
    expect(none.status).toBe('Classical');
    expect(none.mismatch).toBe(true);
  });
  it('a key with an algorithm the declaration does not name is a mismatch', () => {
    const m = { ...reg(12, 4), byAlg: { 9: 12 } };
    expect(rowOf(run(m), 'validator_keys')).toMatchObject({ status: 'Unknown', mismatch: true });
  });
  it('without a registry read the row stays declared with the reason', () => {
    const r = buildPqStatus({ chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null, el: null, registryWhy: 'registry read failed: x', now: NOW });
    expect(rowOf(r, 'validator_keys').evidence).toMatchObject({ source: 'declared' });
    expect(rowOf(r, 'validator_keys').evidence.origin).toContain('registry read failed');
  });
});

describe('getPqStatus over a mocked RPC (5051)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  it('reads latest block, epoch-switch header, registry words and tx window', async () => {
    vi.stubEnv('XDC_QNET5051_RPC_URL', 'http://rpc.test');
    const slotsAsked: string[] = [];
    const block = (n: number, extra: Record<string, unknown> = {}) => ({ number: '0x' + n.toString(16), transactions: [], extraData: v2Extra(n - 900, n - 901, n - 1), validator: '0x' + 'ab'.repeat(3374), validators: '0x', ...extra });
    const headFn = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      const one = (m: any) => {
        if (m.method === 'eth_getBlockByNumber') {
          const n = parseInt(m.params[0], 16);
          if (n === 12_600 - 0 || n === 12_600) return { id: m.id, result: block(n, { validators: '0x' + V.map((a) => a.slice(2)).join('') }) };
          if (n === 12_605) return { id: m.id, result: block(n) };
          return { id: m.id, result: block(n, n === 12_600 + 1 ? { transactions: [{ type: '0x0' }] } : {}) };
        }
        if (m.method === 'eth_getStorageAt') { slotsAsked.push(m.params[1]); return { id: m.id, result: m.params[1] === recordSlot(V[0]!, 0, 0) ? HDR : ZERO }; }
        if (m.method === 'eth_call') return { id: m.id, result: '0x' + '0'.repeat(64) }; // precompile probe: rejects everything
        return { id: m.id, error: 'x' };
      };
      const out = Array.isArray(body) ? body.map(one) : one(body);
      if (!Array.isArray(body) && body.method === 'eth_getBlockByNumber' && body.params[0] === 'latest') return new Response(JSON.stringify({ id: 1, result: block(12_605) }));
      return new Response(JSON.stringify(out));
    });
    vi.stubGlobal('fetch', headFn);
    const r = await getPqStatus(5051, new Date('2030-01-01T00:00:00Z'));
    expect(r.errors).toEqual([]);
    const v = rowOf(r, 'validator_keys');
    expect(v.evidence.source).toBe('measured');
    expect(v.evidence.value).toContain('1 registered PQ keys for 4 validators (Seal 1, Vote 0, Timeout 0, SignTx 0); 0/4 hold');
    expect(slotsAsked).toHaveLength(4 * 4 * 2);
    expect(slotsAsked[0]).toBe(recordSlot(V[0]!, 0, 0));
    expect(rowOf(r, 'block_signature').status).toBe('PQ'); // 3,374 B seal
    const tx = rowOf(r, 'execution_transactions');
    expect(tx.status).toBe('Classical');
    expect(tx.evidence.origin).toContain('blocks 12595–12605');
  });
});
