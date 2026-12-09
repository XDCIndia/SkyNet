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
  const run = (blockNumber: number, sigLen: number) => buildPqStatus({
    chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null,
    el: parseElBlock({ number: '0x' + blockNumber.toString(16), transactions: [], extraData: extra(blockNumber - 1, sigLen) }),
    now: new Date('2026-12-09T00:00:00Z'),
  });
  it('hybrid QC at tip 11,473 → block_signature PQ, measured, chip PQ: consensus', () => {
    const r = run(11473, 3374);
    const b = r.rows.find((x) => x.layer === 'block_signature')!;
    expect(b.status).toBe('PQ');
    expect(b.evidence.source).toBe('measured');
    expect(b.evidence.value).toContain('3 × 3,374 B');
    expect(r.chip).toBe('PQ: consensus');
    expect(PQ_DECLARATIONS[5051]!.layers.execution_transactions!.scheduledAtBlock).toBe(1801);
    expect(PQ_DECLARATIONS[5051]!.layers.validator_keys!.scheme).toBe('ml-dsa-65');
  });
  it('classical QC before block 2700 is not flagged as a mismatch', () => {
    const b = run(2000, 65).rows.find((x) => x.layer === 'block_signature')!;
    expect(b.status).toBe('Unknown');
    expect(b.mismatch).toBe(false);
  });
  it('classical QC after block 2700 IS a mismatch', () => {
    const b = run(3000, 65).rows.find((x) => x.layer === 'block_signature')!;
    expect(b.status).toBe('Classical');
    expect(b.mismatch).toBe(true);
  });
});
