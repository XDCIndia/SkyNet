import { describe, expect, it } from 'vitest';
import { badgeOf, levelOf, notCoveredOf } from '@/lib/pqc-badge';
import type { PqRow } from '@/lib/pq-status';
import { PQ_LAYERS, type PqLayer } from '@/lib/pq-declarations';

const ACVP = { ok: true, ran: 21, passed: 21, tamperedTotal: 10, tamperedRejected: 10 };
const mk = (layer: PqLayer, o: Partial<PqRow> = {}): PqRow => ({
  layer, status: 'Unknown', scheme: null, standard: null, conformance: 'unverified', mismatch: false, declared: null,
  evidence: { value: 'x', source: 'measured', origin: 't', measuredAt: 't' }, ...o,
});
const nist = (layer: PqLayer, scheme = 'ML-DSA-65'): PqRow => mk(layer, { status: 'PQ', scheme, standard: 'FIPS 204' });
const classical = (layer: PqLayer) => mk(layer, { status: 'Classical', scheme: 'secp256k1 ECDSA' });
const chain = (over: Partial<Record<PqLayer, PqRow>>): PqRow[] => PQ_LAYERS.map((l) => over[l] ?? mk(l));
const consensus = { block_signature: nist('block_signature'), validator_keys: nist('validator_keys'), attestation_aggregation: nist('attestation_aggregation') };

describe('levelOf', () => {
  it('Full: every layer NIST PQ', () => {
    const rows = chain({ ...consensus, execution_transactions: nist('execution_transactions'), p2p_handshake: nist('p2p_handshake', 'ML-KEM') });
    expect(levelOf(rows)).toBe('full');
  });
  it('one classical layer is not Full: Hybrid consensus', () => {
    const rows = chain({ ...consensus, execution_transactions: classical('execution_transactions'), p2p_handshake: nist('p2p_handshake', 'ML-KEM') });
    expect(levelOf(rows)).toBe('hybrid');
  });
  it('unmeasured P2P is not Full', () => {
    expect(levelOf(chain({ ...consensus, execution_transactions: nist('execution_transactions') }))).toBe('hybrid');
  });
  it('a reported P2P row can show PQ but does not count toward Full (D5)', () => {
    const reportedP2p = nist('p2p_handshake', 'ML-KEM');
    reportedP2p.evidence = { ...reportedP2p.evidence, source: 'reported' };
    const rows = chain({ ...consensus, execution_transactions: nist('execution_transactions'), p2p_handshake: reportedP2p });
    expect(rows.find((r) => r.layer === 'p2p_handshake')!.status).toBe('PQ');
    expect(levelOf(rows)).toBe('hybrid');
    const b = badgeOf({ rows, acvp: ACVP, consensusCrypto: true });
    expect(b.level).toBe('hybrid');
    // Hybrid consensus is judged on the consensus layers only, so the reported P2P row neither lifts nor lowers it.
    expect(b.reasons.join()).not.toContain('p2p_handshake');
    expect(notCoveredOf(rows, b.level).join('\n')).toContain('P2P key exchange: reported by the nodes, not measured by SkyNet');
  });
  it('a measured P2P row still reaches Full', () => {
    const rows = chain({ ...consensus, execution_transactions: nist('execution_transactions'), p2p_handshake: nist('p2p_handshake', 'ML-KEM') });
    expect(levelOf(rows)).toBe('full');
  });
  it('only P2P is measured-only: a reported non-P2P layer still counts as before', () => {
    const rep = (l: PqLayer) => mk(l, { status: 'PQ', scheme: 'ML-DSA-65', standard: 'FIPS 204', evidence: { value: 'x', source: 'reported', origin: 't', measuredAt: null } });
    const rows = chain({ ...consensus, execution_transactions: rep('execution_transactions'), p2p_handshake: nist('p2p_handshake', 'ML-KEM') });
    expect(levelOf(rows)).toBe('full');
  });
  it('Verify-only: precompiles PQ, consensus classical', () => {
    expect(levelOf(chain({ block_signature: classical('block_signature'), contract_verifiers: nist('contract_verifiers') }))).toBe('verify-only');
  });
  it('Non-standard: PQ with no NIST standard', () => {
    const ns = (l: PqLayer) => mk(l, { status: 'PQ', scheme: 'hash-based' });
    expect(levelOf(chain({ block_signature: ns('block_signature'), validator_keys: ns('validator_keys'), attestation_aggregation: ns('attestation_aggregation') }))).toBe('non-standard');
    expect(levelOf(chain({ ...consensus, validator_keys: mk('validator_keys', { status: 'PQ – non-standard params', standard: 'FIPS 204' }) }))).toBe('non-standard');
  });
  it('Classical and Unknown', () => {
    expect(levelOf(chain({ block_signature: classical('block_signature') }))).toBe('classical');
    expect(levelOf(chain({}))).toBe('unknown');
  });
  it('partial NIST consensus with an unmeasured layer is not Hybrid', () => {
    expect(levelOf(chain({ block_signature: nist('block_signature') }))).toBe('unknown');
  });
});

describe('badgeOf verification', () => {
  const hybrid = chain({ ...consensus, execution_transactions: classical('execution_transactions') });
  it('hybrid stays Declared while QC/seal crypto is not verified', () => {
    const b = badgeOf({ rows: hybrid, acvp: ACVP });
    expect([b.level, b.verification]).toEqual(['hybrid', 'declared']);
    expect(b.reasons.join()).toContain('not cryptographically verified');
  });
  it('hybrid is Verified only when everything passes', () => {
    expect(badgeOf({ rows: hybrid, acvp: ACVP, consensusCrypto: true }).verification).toBe('verified');
    expect(badgeOf({ rows: hybrid, acvp: { ...ACVP, ok: false }, consensusCrypto: true }).verification).toBe('declared');
    expect(badgeOf({ rows: hybrid, acvp: null, consensusCrypto: true }).verification).toBe('declared');
  });
  it('mismatch drops to Declared', () => {
    const rows = chain({ ...consensus, block_signature: { ...consensus.block_signature, mismatch: true } });
    expect(badgeOf({ rows, acvp: ACVP, consensusCrypto: true }).verification).toBe('declared');
  });
  it('declared-only evidence cannot be Verified', () => {
    const decl = { ...consensus.block_signature, evidence: { ...consensus.block_signature.evidence, source: 'declared' as const } };
    expect(badgeOf({ rows: chain({ ...consensus, block_signature: decl }), acvp: ACVP, consensusCrypto: true }).verification).toBe('declared');
  });
  it('Verify-only can be Verified from a measured precompile probe', () => {
    const b = badgeOf({ rows: chain({ contract_verifiers: nist('contract_verifiers') }), acvp: ACVP });
    expect([b.level, b.verification]).toEqual(['verify-only', 'verified']);
  });
  it('Non-standard, Classical and Unknown are always Declared', () => {
    for (const rows of [chain({}), chain({ block_signature: classical('block_signature') })]) expect(badgeOf({ rows, acvp: ACVP, consensusCrypto: true }).verification).toBe('declared');
  });
});
