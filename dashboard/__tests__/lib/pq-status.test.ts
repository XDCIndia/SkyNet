import { describe, expect, it } from 'vitest';
import { buildPqStatus, chipOf, parseBeacon, parseElBlock } from '@/lib/pq-status';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { conformanceOf } from '@/lib/pq-standards';

const hex = (n: number) => '0x' + 'ab'.repeat(n);
const NOW = new Date('2026-12-08T12:00:00Z');

// Recorded shape of pq-devnet-2 (708091750), Lighthouse v8.4.0-rc.0-522d299, 8 Dec 2026.
const block = {
  version: 'pq',
  data: {
    signature: hex(2404),
    message: { body: {
      attestations: [{ aggregation_bits: '0x01', committee_bits: '0x01', data: {} }],
      proof: hex(207756), graffiti: hex(32),
    } },
  },
};
const validator = { data: { validator: { pubkey: hex(32) } } };
const spec = { data: { PQ_FORK_VERSION: '0xe0770090', PQ_FORK_EPOCH: '0', MAX_ATTESTATIONS_PQ: '16', SLOTS_PER_EPOCH: '32' } };
const elBlock = { number: '0x448', transactions: [{ type: '0x2' }, { type: '0x3' }] };

const base = PQ_DECLARATIONS[708091750]!;
const run = (decl: any = base, b: any = block, v: any = validator) =>
  buildPqStatus({ chainId: 708091750, decl, beacon: parseBeacon(b, v, spec), el: parseElBlock(elBlock), now: NOW });
const row = (r: ReturnType<typeof run>, l: string) => r.rows.find(x => x.layer === l)!;

describe('pq-status 708091750', () => {
  it('shows the declared devnet-4 transport and the registry spec link (declared, not measured)', () => {
    const r = run();
    expect(r.declared).toMatchObject({
      Transport: 'WOOF announce-and-pull (PUSH_PHASE=0ms, REQUEST_DELAY=0ms)',
      Signatures: 'two-layer leanXMSS',
      Spec: 'https://notes.ethereum.org/@ethpandaops/pq-devnet-4',
    });
  });

  const r = run();
  it('block signature PQ, 2404 B', () => {
    expect(row(r, 'block_signature').status).toBe('PQ');
    expect(row(r, 'block_signature').evidence.value).toBe('2,404 B');
    expect(row(r, 'block_signature').mismatch).toBe(false);
  });
  it('keys PQ, 32 B', () => {
    expect(row(r, 'validator_keys').status).toBe('PQ');
    expect(row(r, 'validator_keys').evidence.value).toBe('32 B');
  });
  it('aggregation PQ via proof 207,756 B', () => {
    expect(row(r, 'attestation_aggregation').status).toBe('PQ');
    expect(row(r, 'attestation_aggregation').evidence.value).toContain('207,756 B');
  });
  it('EL txs Classical, others Unknown, chip consensus', () => {
    expect(row(r, 'execution_transactions').status).toBe('Classical');
    expect(row(r, 'p2p_handshake').status).toBe('Unknown');
    expect(row(r, 'rpc_tls').status).toBe('Unknown');
    expect(r.chip).toBe('PQ: consensus');
    expect(r.forkSpec.PQ_FORK_EPOCH).toBe('0');
    expect(r.forkSpec.SLOTS_PER_EPOCH).toBeUndefined();
  });
  it('never conformant without a passed check', () => {
    expect(row(r, 'block_signature').conformance).toBe('unverified');
    expect(conformanceOf('ml-dsa-65', false)).toBe('unverified');
    expect(conformanceOf('ml-dsa-65', true)).toBe('conformant');
  });
});

describe('mismatch', () => {
  it('declared ML-DSA-65 but 65 B signature -> Classical + mismatch', () => {
    const decl = { ...base, layers: { block_signature: { scheme: 'ml-dsa-65' } } };
    const r = run(decl, { ...block, data: { ...block.data, signature: hex(65) } });
    expect(row(r, 'block_signature').status).toBe('Classical');
    expect(row(r, 'block_signature').mismatch).toBe(true);
  });
  it('declared ML-DSA-44 but 3000 B signature -> mismatch', () => {
    const decl = { ...base, layers: { block_signature: { scheme: 'ml-dsa-44' } } };
    const r = run(decl, { ...block, data: { ...block.data, signature: hex(3000) } });
    expect(row(r, 'block_signature').mismatch).toBe(true);
    expect(row(r, 'block_signature').status).toBe('Unknown');
  });
});

describe('no endpoint / declared-only', () => {
  it('20199 is Unknown with reason', () => {
    const r = buildPqStatus({ chainId: 20199, decl: PQ_DECLARATIONS[20199]!, beacon: null, el: null });
    expect(r.chip).toBe('Unknown');
    expect(r.rows.every(x => x.status === 'Unknown')).toBe(true);
    expect(r.rows[0]!.evidence.origin).toBe('no endpoint configured');
  });
  it('5051 shows declared scheduled layers, still Unknown (no measurement)', () => {
    const r = buildPqStatus({ chainId: 5051, decl: PQ_DECLARATIONS[5051]!, beacon: null, el: null });
    const e = row(r, 'contract_verifiers');
    expect(e.status).toBe('Unknown');
    expect(e.evidence.source).toBe('declared');
    expect(e.evidence.value).toContain('1,801');
    expect(row(r, 'block_signature').evidence.value).toContain('2,700');
  });
  it('chip: full / Classical', () => {
    const mk = (l: string, status: any) => ({ layer: l, status } as any);
    expect(chipOf([mk('block_signature', 'PQ'), mk('execution_transactions', 'PQ')])).toBe('PQ: full');
    expect(chipOf([mk('block_signature', 'Classical')])).toBe('Classical');
  });
});
