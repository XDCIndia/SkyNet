/**
 * Post-quantum scheme table (#1268). Dependency-free: safe for client + server.
 * Sizes are in bytes. `sig`/`pk` = exact allowed lengths, `sigMax` = upper bound.
 */
export type Standard =
  | 'FIPS 203' | 'FIPS 204' | 'FIPS 205' | 'FIPS 206' | 'SP 800-208 / RFC 8391 / RFC 8554' | null;

export interface SchemeSpec {
  label: string;
  /** Classical schemes are never PQ, whatever the declaration says. */
  classical?: boolean;
  standard: Standard;
  family: string;
  sig?: number[];
  sigMax?: number;
  pk?: number[];
  /** Parameter set AND hash function are the ones the standard approves. */
  approvedParams: boolean;
}

export const SCHEMES: Record<string, SchemeSpec> = {
  ecdsa: { label: 'secp256k1 ECDSA', classical: true, standard: null, family: 'classical', sig: [65], approvedParams: false },
  bls: { label: 'BLS12-381', classical: true, standard: null, family: 'classical', sig: [96], pk: [48], approvedParams: false },
  'ml-kem': { label: 'ML-KEM', standard: 'FIPS 203', family: 'lattice KEM', approvedParams: true },
  'ml-dsa-44': { label: 'ML-DSA-44', standard: 'FIPS 204', family: 'lattice signature', sig: [2420], pk: [1312], approvedParams: true },
  'ml-dsa-65': { label: 'ML-DSA-65', standard: 'FIPS 204', family: 'lattice signature', sig: [3309], pk: [1952], approvedParams: true },
  'ml-dsa-87': { label: 'ML-DSA-87', standard: 'FIPS 204', family: 'lattice signature', sig: [4627], pk: [2592], approvedParams: true },
  'slh-dsa': { label: 'SLH-DSA (SPHINCS+)', standard: 'FIPS 205', family: 'stateless hash-based signature', approvedParams: true },
  'fn-dsa-512': { label: 'FN-DSA-512', standard: 'FIPS 206', family: 'lattice signature', sigMax: 666, pk: [897], approvedParams: true },
  'fn-dsa-1024': { label: 'FN-DSA-1024', standard: 'FIPS 206', family: 'lattice signature', sigMax: 1280, pk: [1793], approvedParams: true },
  'xmss-lms': { label: 'XMSS / LMS', standard: 'SP 800-208 / RFC 8391 / RFC 8554', family: 'stateful hash-based signature', approvedParams: true },
  // pq-devnet-2..4: active scheme unconfirmed (binary has LeanXmss + LeanSphincs). Not provably standard.
  // pq-devnet-4's spec declares two-layer leanXMSS; that is shown as a declared value (pq-declarations), the parameters are not independently verified.
  'hash-based-lean-unconfirmed': {
    label: 'hash-based (lean XMSS/SPHINCS family, unconfirmed)', standard: null, family: 'hash-based', pk: [32], approvedParams: false,
  },
};

/** Known classical sizes used to flag a "PQ" declaration the chain contradicts. */
export const CLASSICAL_SIG_BYTES = [65, 96];
export const CLASSICAL_PK_BYTES = [20, 33, 48, 64, 65];

export type Conformance = 'conformant' | 'non-standard' | 'unverified';

/**
 * Conformance rule (#1268). "conformant" needs a scheme in an approved family
 * AND a passed parameter/hash check (`paramCheckPassed`). Sizes alone never
 * prove the hash function, so without the check the answer is 'unverified'.
 * A scheme known to use unapproved params/hash is 'non-standard'.
 */
export function conformanceOf(schemeId: string | undefined, paramCheckPassed: boolean): Conformance {
  const s = schemeId ? SCHEMES[schemeId] : undefined;
  if (!s || s.classical) return 'unverified';
  if (s.standard && s.approvedParams && paramCheckPassed) return 'conformant';
  return 'unverified';
}

export function sigMatches(s: SchemeSpec, len: number): boolean | null {
  if (s.sig) return s.sig.includes(len);
  if (s.sigMax) return len > 0 && len <= s.sigMax;
  return null; // no size spec: cannot compare
}
