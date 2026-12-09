import { describe, expect, it } from 'vitest';
import { parseQcFromExtraData } from '@/lib/qc-extra-data';
import { buildPqStatus, parseElBlock } from '@/lib/pq-status';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { hasRegistryEntry, getChainConfig } from '@/lib/chains';

// Minimal RLP encoder, enough to rebuild the shape seen on 5051 (XDC QNet).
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

describe('parseQcFromExtraData (5051 shapes)', () => {
  it('block 2701: 3 × 3,374 B hybrid, certifies 2700', () => {
    expect(parseQcFromExtraData(extra(2700, 3374))).toEqual({ certifies: 2700, signatures: 3, sigLens: [3374, 3374, 3374], kind: 'hybrid' });
  });
  it('block 2700: 3 × 65 B classical', () => {
    expect(parseQcFromExtraData(extra(2699, 65))?.kind).toBe('ecdsa');
  });
  it('rejects V1 / garbage / empty', () => {
    expect(parseQcFromExtraData('0x')).toBeNull();
    expect(parseQcFromExtraData('0x01c0')).toBeNull();
    expect(parseQcFromExtraData('0x02ffff')).toBeNull();
    expect(parseQcFromExtraData(null)).toBeNull();
  });
});

describe('5051 registry + PQ status', () => {
  it('is a registry chain with an RPC key (blocks/block APIs stop answering UNKNOWN_CHAIN_ID)', () => {
    expect(hasRegistryEntry(5051)).toBe(true);
    expect(getChainConfig(5051).rpcEnvKey).toBe('XDC_QNET5051_RPC_URL');
    expect(PQ_DECLARATIONS[5051]!.rpcEnvKey).toBe('XDC_QNET5051_RPC_URL');
  });
  const hexN = (n: number) => '0x' + 'ab'.repeat(n);
  const run = (blockNumber: number, sigLen: number, sealLen = sigLen) => buildPqStatus({
    chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null,
    el: parseElBlock({ number: '0x' + blockNumber.toString(16), transactions: [], extraData: extra(blockNumber - 1, sigLen), validator: hexN(sealLen) }),
    now: new Date('2026-12-09T00:00:00Z'),
  });
  const get = (r: ReturnType<typeof run>, l: string) => r.rows.find((x) => x.layer === l)!;
  it('hybrid seal and QC at tip 11,473 → both rows PQ, measured, chip PQ: consensus', () => {
    const r = run(11473, 3374);
    const b = get(r, 'block_signature');
    expect(b.status).toBe('PQ');
    expect(b.evidence.value).toBe('seal in block 11,473: 3,374 B (65 B ECDSA + 3,309 B ML-DSA-65)');
    const a = get(r, 'attestation_aggregation');
    expect(a.status).toBe('PQ');
    expect(a.evidence.source).toBe('measured');
    expect(a.evidence.value).toContain('3 × 3,374 B');
    expect(r.chip).toBe('PQ: consensus');
  });
  it('block 2700 shape: hybrid seal, classical QC (QC turns hybrid at 2701)', () => {
    const r = run(2700, 65, 3374);
    expect(get(r, 'block_signature').status).toBe('PQ');
    const a = get(r, 'attestation_aggregation');
    expect(a.status).toBe('Unknown');
    expect(a.mismatch).toBe(false);
    expect(a.evidence.source).toBe('declared');
  });
  it('classical seal before 2700 is not a mismatch; after 2700 it is', () => {
    const before = get(run(2000, 65), 'block_signature');
    expect(before.status).toBe('Unknown');
    expect(before.mismatch).toBe(false);
    const after = get(run(3000, 65), 'block_signature');
    expect(after.status).toBe('Classical');
    expect(after.mismatch).toBe(true);
    expect(get(run(3000, 65), 'attestation_aggregation').mismatch).toBe(true);
  });
  it('declares the remaining 5051 layers', () => {
    const L = PQ_DECLARATIONS[5051]!.layers;
    expect(L.attestation_aggregation).toMatchObject({ scheme: 'ml-dsa-65', scheduledAtBlock: 2701 });
    expect(L.contract_verifiers!.scheduledAtBlock).toBe(1801);
    expect(L.rpc_tls).toMatchObject({ scheme: 'ml-kem' });
    expect(L.rpc_tls!.note).toMatch(/X25519MLKEM768.*classical/);
    const r = run(11473, 3374);
    expect(get(r, 'rpc_tls')).toMatchObject({ status: 'Unknown', evidence: { source: 'declared' } });
  });
});

describe('5051 execution_transactions', () => {
  const run = (txs: any[]) => buildPqStatus({ chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null, el: parseElBlock({ number: '0x2f4d', transactions: txs, extraData: '0x02c0' }), now: new Date('2026-12-09T00:00:00Z') });
  it('ECDSA-only transactions read Classical, no mismatch (the PQ tx type is not enabled)', () => {
    const r = run([{ type: '0x0' }, { type: '0x2' }]).rows.find((x) => x.layer === 'execution_transactions')!;
    expect(r).toMatchObject({ status: 'Classical', mismatch: false, evidence: { source: 'measured' } });
  });
  it('an empty window shows the declared classical scheme, not a measurement', () => {
    const r = run([]).rows.find((x) => x.layer === 'execution_transactions')!;
    expect(r.status).toBe('Unknown');
    expect(r.evidence.source).toBe('declared');
    expect(r.evidence.value).toContain('ECDSA');
    expect(r.evidence.origin).toContain('no transactions in latest block');
  });
});
