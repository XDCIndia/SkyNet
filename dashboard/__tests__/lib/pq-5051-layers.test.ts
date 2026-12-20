import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicKey, verify } from 'node:crypto';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { PRECOMPILE_VECTORS } from '@/lib/pq-precompile-vectors';
import { buildPqProgress } from '@/lib/pq-progress';
import { v2Extra } from '../helpers/xdpos-v2-extra';
import { PQ_FETCH_USER_AGENT, buildPqStatus, getPqStatus, parseElBlock, precompileInput, type PqStatusResult, type PrecompileMeasure } from '@/lib/pq-status';

// rpc_tls is read from the probe store, not the RPC: no database in these tests, so no stored probe.
vi.mock('@/lib/pq-layer-store', () => ({ latestProbes: vi.fn(async () => []) }));

const DECL = PQ_DECLARATIONS[5051]!;
const row = (r: PqStatusResult, l: string) => r.rows.find((x) => x.layer === l)!;
const ML = '0x0000000000000000000000000000000000000113';
const SLH = '0x0000000000000000000000000000000000000115';
const ONE = '0x' + '0'.repeat(63) + '1';
const ZERO = '0x' + '0'.repeat(64);
const NOW = new Date('2026-12-09T02:00:00Z');
const VALS = '0x' + ['d3d9bb00acea28df04634a5dfe3bf22b7daee928', '4a69c0b6907d7c55bdef72b534a185152eab06cf'].join('');
const hexOf = (n: number) => '0x' + 'ab'.repeat(n);

const probe = (valid: boolean | null, tampered: boolean | null): PrecompileMeasure => ({
  blockNumber: 13_600,
  probes: [{ address: ML, label: 'ML-DSA-65', valid, tampered }, { address: SLH, label: 'SLH-DSA-SHA2-128s', valid, tampered }],
});
const run = (precompiles?: PrecompileMeasure | null, precompilesWhy?: string, el = parseElBlock({ number: '0x3520', transactions: [], extraData: '0x02c0', validator: hexOf(3374) })) =>
  buildPqStatus({ chainId: 5051, decl: DECL, beacon: null, el, precompiles, precompilesWhy, now: NOW });

describe('5051 precompile vectors', () => {
  it('have the sizes the precompiles expect (ML-DSA-65: 1,952 / 3,309; SLH-DSA-128s: 32 / 7,856)', () => {
    const size = (h: string) => h.length / 2;
    expect([size(PRECOMPILE_VECTORS['ml-dsa-65']!.pk), size(PRECOMPILE_VECTORS['ml-dsa-65']!.sig)]).toEqual([1952, 3309]);
    expect([size(PRECOMPILE_VECTORS['slh-dsa-sha2-128s']!.pk), size(PRECOMPILE_VECTORS['slh-dsa-sha2-128s']!.sig)]).toEqual([32, 7856]);
  });
  it('input is pk ‖ sig ‖ msg, and the tampered variant differs in exactly one bit of signature byte 10', () => {
    const v = PRECOMPILE_VECTORS['ml-dsa-65']!;
    const good = precompileInput('ml-dsa-65', false);
    const bad = precompileInput('ml-dsa-65', true);
    expect(good).toBe('0x' + v.pk + v.sig + v.msg);
    expect(bad.length).toBe(good.length);
    const diff = [...good].map((c, i) => (c === bad[i] ? -1 : i)).filter((i) => i >= 0);
    expect(diff).toHaveLength(1);
    expect((diff[0]! - 2) / 2 | 0).toBe(1952 + 10);
    expect(() => precompileInput('nope', false)).toThrow();
  });
  // Independent check that the stored vectors are real signatures (Node's OpenSSL 3.5 build; skipped where it has no ML-DSA / SLH-DSA).
  const spki: Record<string, string> = { 'ml-dsa-65': '308207b2300b0609608648016503040312038207a100', 'slh-dsa-sha2-128s': '3030300b0609608648016503040314032100' };
  const verifies = (name: string, tampered: boolean): boolean | 'unsupported' => {
    const v = PRECOMPILE_VECTORS[name]!;
    try {
      const key = createPublicKey({ key: Buffer.from(spki[name]! + v.pk, 'hex'), format: 'der', type: 'spki' });
      const sig = Buffer.from(tampered ? precompileInput(name, true).slice(2 + (v.pk.length), 2 + v.pk.length + v.sig.length) : v.sig, 'hex');
      return verify(null, Buffer.from(v.msg, 'hex'), key, sig);
    } catch (e: any) { return /unsupported|unknown|invalid|not supported/i.test(String(e?.message)) && !tampered ? 'unsupported' : false; }
  };
  for (const name of ['ml-dsa-65', 'slh-dsa-sha2-128s']) {
    it(`${name}: valid vector verifies and tampered vector does not (independent implementation)`, (ctx) => {
      const ok = verifies(name, false);
      if (ok === 'unsupported' && !process.env.CI) return ctx.skip();
      expect(ok).toBe(true);
      expect(verifies(name, true)).toBe(false);
    });
  }
});

describe('5051 contract_verifiers (precompiles)', () => {
  it('valid accepted + tampered rejected on both -> PQ, measured', () => {
    const r = row(run(probe(true, false)), 'contract_verifiers');
    expect(r.status).toBe('PQ');
    expect(r.mismatch).toBe(false);
    expect(r.evidence.source).toBe('measured');
    expect(r.evidence.value).toContain('ML-DSA-65 (0x…113): valid vector accepted, tampered vector rejected');
    expect(r.evidence.value).toContain('SLH-DSA-SHA2-128s (0x…115): valid vector accepted, tampered vector rejected');
    expect(r.evidence.origin).toContain('eth_call');
  });
  it('rejecting a valid signature is a mismatch, not PQ', () => {
    const r = row(run(probe(false, false)), 'contract_verifiers');
    expect(r.status).toBe('Unknown');
    expect(r.mismatch).toBe(true);
  });
  it('accepting a tampered signature is a mismatch', () => {
    const r = row(run(probe(true, true)), 'contract_verifiers');
    expect(r.mismatch).toBe(true);
    expect(r.evidence.value).toContain('tampered vector accepted');
  });
  it('an unexpected answer (for example an empty result) is a mismatch', () => {
    const r = row(run(probe(null, null)), 'contract_verifiers');
    expect(r.mismatch).toBe(true);
    expect(r.evidence.value).toContain('unexpected answer');
  });
  it('one precompile wrong is enough for a mismatch', () => {
    const m = probe(true, false); m.probes[1]!.tampered = true;
    expect(row(run(m), 'contract_verifiers').mismatch).toBe(true);
  });
  it('no measurement -> declared, Unknown, with the reason', () => {
    const r = row(run(null, 'precompile probe failed: HTTP 403'), 'contract_verifiers');
    expect(r.status).toBe('Unknown');
    expect(r.evidence.source).toBe('declared');
    expect(r.evidence.origin).toContain('HTTP 403');
    expect(r.mismatch).toBe(false);
  });
});

describe('5051 declared-only layers', () => {
  const r = run(probe(true, false));
  it('p2p_handshake is declared from the node start flags (validators strict, public RPC node on), never measured, and not counted as measured PQ', () => {
    const p = row(r, 'p2p_handshake');
    expect(p.status).toBe('Unknown');
    expect(p.evidence.source).toBe('declared');
    expect(p.evidence.value).toContain('the validators start with --rlpx.pq strict');
    expect(p.evidence.value).toContain('the public RPC node starts with --rlpx.pq on');
    expect(p.evidence.value).not.toMatch(/every node/);
    expect(p.evidence.value).toContain('node start flags');
    expect(p.evidence.value).not.toMatch(/measured on/);
    expect(p.evidence.value).not.toMatch(/partial|compat/);
    expect(p.evidence.origin).toContain('not measurable over the public RPC');
    expect(p.evidence.measuredAt).toBeNull();
  });
  it('rpc_tls is declared as hybrid key exchange with classical certificates', () => {
    const t = row(r, 'rpc_tls');
    expect(t.status).toBe('Unknown');
    expect(t.evidence.source).toBe('declared');
    expect(t.evidence.value).toContain('hybrid key exchange');
    expect(t.evidence.value).toContain('classical certificates');
  });
  it('execution_transactions stays declared classical (0x50 is not live) and the chip stays consensus-only', () => {
    const tx = row(r, 'execution_transactions');
    expect(tx.status).toBe('Unknown');
    expect(tx.declared?.scheme).toBe('ecdsa');
    expect(tx.evidence.value).toContain('ECDSA only');
    expect(r.chip).toBe('PQ: consensus');
  });
  it('covers every layer exactly once', () => {
    expect(r.rows.map((x) => x.layer)).toEqual(['block_signature', 'validator_keys', 'attestation_aggregation', 'execution_transactions', 'contract_verifiers', 'p2p_handshake', 'rpc_tls']);
  });
});

describe('getPqStatus 5051 over a mocked RPC', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const setup = (head: number, answers: { valid: string; tampered: string }) => {
    vi.stubEnv('XDC_QNET5051_RPC_URL', `http://rpc-${head}.test`);
    const calls: { method: string; ua: string | null; to?: string; len?: number }[] = [];
    const block = (n: number) => ({ number: '0x' + n.toString(16), transactions: [], extraData: v2Extra(n - 900, n - 901, n - 1, 3374), validator: hexOf(3374), validators: n % 900 === 0 ? VALS : '0x' });
    const fn = vi.fn(async (_url: string, init: any) => {
      const ua = new Headers(init.headers).get('user-agent');
      const body = JSON.parse(init.body);
      const one = (m: any) => {
        calls.push({ method: m.method, ua, to: m.params?.[0]?.to, len: m.params?.[0]?.data?.length });
        if (m.method === 'eth_getBlockByNumber') return { id: m.id, result: block(m.params[0] === 'latest' ? head : parseInt(m.params[0], 16)) };
        if (m.method === 'eth_getStorageAt') return { id: m.id, result: ZERO };
        if (m.method === 'eth_call') {
          const tampered = m.params[0].data !== precompileInput(m.params[0].to === ML ? 'ml-dsa-65' : 'slh-dsa-sha2-128s', false);
          return { id: m.id, result: tampered ? answers.tampered : answers.valid };
        }
        return { id: m.id, error: 'x' };
      };
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    });
    vi.stubGlobal('fetch', fn);
    return calls;
  };

  it('probes both precompiles with eth_call, reports PQ, and sends an explicit User-Agent on every request', async () => {
    const calls = setup(13_600, { valid: ONE, tampered: ZERO });
    const r = await getPqStatus(5051, new Date('2031-01-01T00:00:00Z'));
    expect(r.errors).toEqual([]);
    const c = row(r, 'contract_verifiers');
    expect(c.status).toBe('PQ');
    expect(c.evidence.source).toBe('measured');
    const ec = calls.filter((x) => x.method === 'eth_call');
    expect(ec.map((x) => x.to)).toEqual([ML, ML, SLH, SLH]);
    expect(calls.length).toBeGreaterThan(4);
    expect(new Set(calls.map((x) => x.ua))).toEqual(new Set([PQ_FETCH_USER_AGENT]));
    expect(PQ_FETCH_USER_AGENT).not.toMatch(/python|urllib|node|undici/i);
    expect(row(r, 'p2p_handshake').evidence.source).toBe('declared');
  });

  it('reuses the precompile answer for 10 minutes (the vectors are large)', async () => {
    const calls = setup(13_601, { valid: ONE, tampered: ZERO });
    await getPqStatus(5051, new Date('2031-02-01T00:00:00Z'));
    await getPqStatus(5051, new Date('2031-02-01T00:03:00Z'));
    expect(calls.filter((x) => x.method === 'eth_call')).toHaveLength(4);
    await getPqStatus(5051, new Date('2031-02-01T00:11:00Z'));
    expect(calls.filter((x) => x.method === 'eth_call')).toHaveLength(8);
  });

  it('a verifier that accepts the tampered vector is flagged', async () => {
    setup(13_602, { valid: ONE, tampered: ONE });
    const r = await getPqStatus(5051, new Date('2031-03-01T00:00:00Z'));
    const c = row(r, 'contract_verifiers');
    expect(c.mismatch).toBe(true);
    expect(c.status).toBe('Unknown');
  });

  it('an empty eth_call result (no precompile) is flagged, not read as PQ', async () => {
    setup(13_603, { valid: '0x', tampered: '0x' });
    const r = await getPqStatus(5051, new Date('2031-04-01T00:00:00Z'));
    expect(row(r, 'contract_verifiers').mismatch).toBe(true);
  });

  it('before the precompile block there is no probe and the row is declared', async () => {
    const calls = setup(1_000, { valid: ONE, tampered: ZERO });
    const r = await getPqStatus(5051, new Date('2031-05-01T00:00:00Z'));
    expect(calls.some((x) => x.method === 'eth_call')).toBe(false);
    const c = row(r, 'contract_verifiers');
    expect(c.evidence.source).toBe('declared');
    expect(c.evidence.origin).toContain('before the precompile block 5,400');
  });

  it('an RPC error on eth_call is reported as unmeasured, not as a verifier answer', async () => {
    vi.stubEnv('XDC_QNET5051_RPC_URL', 'http://rpc-err.test');
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: any) => {
      const body = JSON.parse(init.body);
      const one = (m: any) => m.method === 'eth_call' ? { id: m.id, error: { code: -32000, message: 'boom' } }
        : m.method === 'eth_getStorageAt' ? { id: m.id, result: ZERO }
        : { id: m.id, result: { number: '0x3520', transactions: [], extraData: '0x02c0', validator: hexOf(3374), validators: '0x' } };
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    }));
    const r = await getPqStatus(5051, new Date('2031-06-01T00:00:00Z'));
    const c = row(r, 'contract_verifiers');
    expect(c.mismatch).toBe(false);
    expect(c.evidence.source).toBe('declared');
    expect(r.errors.join(' ')).toContain('precompile probe failed');
  });
});

describe('pq-progress Apps cell for 5051', () => {
  const tip = { lastBlockNumber: 13_600, historicalPeriodMs: null };
  it('shows the measured precompile probe when it passed', () => {
    const p = buildPqProgress({ now: NOW, tips: { 5051: tip }, statuses: { 5051: run(probe(true, false)) } });
    const apps = p.chains.find((c) => c.chainId === 5051)!.cells.apps;
    expect(apps.basis).toBe('Measured');
    expect(apps.source.kind).toBe('measured');
    expect(apps.detail).toContain('valid vector accepted, tampered vector rejected');
  });
  it('falls back to the schedule when the probe did not run', () => {
    const p = buildPqProgress({ now: NOW, tips: { 5051: tip }, statuses: { 5051: run(null, 'precompile probe failed: x') } });
    const apps = p.chains.find((c) => c.chainId === 5051)!.cells.apps;
    expect(apps.source.kind).toBe('schedule');
  });
});
