/**
 * PQC compliance badge (#1270). `badgeOf` is a pure function of the per-layer rows from #1268:
 * the lowest true level wins, and "Verified" needs every check to pass for real. Nothing here sets a badge by hand.
 * Dependency-free so the client can import the types and labels.
 */
import type { PqRow } from './pq-status';
import type { PqLayer } from './pq-declarations';

export type PqcLevel = 'full' | 'hybrid' | 'verify-only' | 'non-standard' | 'classical' | 'unknown';
export type PqcVerification = 'verified' | 'declared';

export const LEVEL_LABEL: Record<PqcLevel, string> = {
  full: 'PQC: Full', hybrid: 'PQC: Hybrid consensus', 'verify-only': 'PQC: Verify-only',
  'non-standard': 'PQC: Non-standard', classical: 'Classical', unknown: 'Unknown',
};

/** Layers that make up consensus: seals, votes/QCs and the validator keys behind them. */
const CONSENSUS: PqLayer[] = ['block_signature', 'attestation_aggregation', 'validator_keys'];
/** Layers that must all be NIST PQ for "Full". RPC TLS and verify precompiles do not decide it. */
const FULL: PqLayer[] = [...CONSENSUS, 'execution_transactions', 'p2p_handshake'];

export interface AcvpSummary { ok: boolean; ran: number; passed: number; tamperedTotal: number; tamperedRejected: number }
export interface BadgeInput {
  rows: PqRow[];
  /** NIST ACVP result for the vendored vectors; null = not run. */
  acvp: AcvpSummary | null;
  /** Every sampled QC and seal verified cryptographically (both halves). Nothing sets this true yet. */
  consensusCrypto?: boolean;
}
export interface Badge { level: PqcLevel; label: string; verification: PqcVerification; reasons: string[] }

const row = (rows: PqRow[], l: PqLayer) => rows.find((r) => r.layer === l);
const isPq = (r?: PqRow) => !!r && (r.status === 'PQ' || r.status === 'PQ – non-standard params');
/** PQ with a NIST standard and approved params. A scheme with no NIST standard (or flagged non-standard) is not. */
const isNistPq = (r?: PqRow) => !!r && r.status === 'PQ' && r.standard !== null && r.conformance !== 'non-standard';
/** Layers whose PQ row only counts toward "Full" when SkyNet measured it. A node's own report (`reported`) can show PQ but never decides the badge. */
const MEASURED_ONLY: PqLayer[] = ['p2p_handshake'];
const countsForFull = (rows: PqRow[], l: PqLayer) => {
  const r = row(rows, l);
  return isNistPq(r) && (!MEASURED_ONLY.includes(l) || r!.evidence.source === 'measured');
};
const isNonNistPq = (r?: PqRow) => isPq(r) && !isNistPq(r);
/** ACVP vectors exist for these schemes only. */
const acvpCovers = (r?: PqRow) => !!r && (r.scheme === 'ML-DSA-65' || !!r.scheme?.startsWith('SLH-DSA'));

export function levelOf(rows: PqRow[]): PqcLevel {
  const c = CONSENSUS.map((l) => row(rows, l));
  if (c.every(isNistPq)) return FULL.every((l) => countsForFull(rows, l)) ? 'full' : 'hybrid';
  if (c.some(isNonNistPq)) return 'non-standard';
  if (isNistPq(row(rows, 'contract_verifiers'))) return 'verify-only';
  if (rows.some(isNonNistPq)) return 'non-standard';
  if (c.some((r) => r?.status === 'Classical')) return 'classical';
  return 'unknown';
}

export function badgeOf({ rows, acvp, consensusCrypto = false }: BadgeInput): Badge {
  const level = levelOf(rows);
  const label = LEVEL_LABEL[level];
  const why: string[] = [];
  const mismatched = rows.filter((r) => r.mismatch).map((r) => r.layer);
  if (mismatched.length) why.push(`declared and measured disagree: ${mismatched.join(', ')}`);
  const need = level === 'full' ? FULL : level === 'hybrid' ? CONSENSUS : level === 'verify-only' ? (['contract_verifiers'] as PqLayer[]) : null;
  if (!need) why.push(`${label}: Verified is only given to NIST PQ levels (Full, Hybrid consensus, Verify-only)`);
  else {
    for (const l of need) {
      const r = row(rows, l)!;
      if (r.evidence.source === 'reported') why.push(`${l}: reported by the nodes, not measured`);
      else if (r.evidence.source !== 'measured') why.push(`${l}: not measured`);
      if (!acvpCovers(r)) why.push(`${l}: no NIST ACVP vectors for ${r.scheme}`);
    }
    if (!acvp?.ok) why.push('NIST ACVP vectors did not all pass (or were not run)');
    if (level !== 'verify-only' && !consensusCrypto) why.push('QC and seal signatures are size-checked, not cryptographically verified');
  }
  return { level, label, verification: why.length ? 'declared' : 'verified', reasons: why };
}

/** Plain list of what the badge does not cover. */
export function notCoveredOf(rows: PqRow[], level: PqcLevel, consensusCrypto = false): string[] {
  const out: string[] = [];
  const names: Record<string, string> = {
    block_signature: 'Block seals', validator_keys: 'Validator keys', attestation_aggregation: 'Consensus votes / QCs',
    execution_transactions: 'Transactions / accounts', contract_verifiers: 'PQ verify precompiles', p2p_handshake: 'P2P key exchange', rpc_tls: 'Public RPC TLS (proxy-terminated)',
  };
  for (const r of rows) {
    // 'proxy-terminated' only where SkyNet probes the endpoint (declared or measured), not on every chain.
    const n = r.layer === 'rpc_tls' && r.evidence.source !== 'measured' && !/proxy-terminated/.test(r.declared?.note ?? '') ? 'RPC TLS' : names[r.layer] ?? r.layer;
    if (r.layer === 'execution_transactions' && r.status === 'Classical') out.push(`${n}: classical${r.declared?.note ? ` (${r.declared.note})` : ''}; PQ transactions are not tested`);
    else if (r.evidence.source === 'reported') out.push(`${n}: reported by the nodes, not measured by SkyNet${r.status === 'Unknown' ? '' : ` (${r.status})`}`);
    else if (r.evidence.source !== 'measured') out.push(`${n}: not measured${r.declared ? ` (declared ${r.declared.label})` : ''}`);
  }
  if (rows.some((r) => r.layer === 'rpc_tls' && r.evidence.source === 'measured')) out.push('Public RPC TLS (proxy-terminated): only the key exchange at the public endpoint is probed; the node-to-proxy hop and any CDN-to-origin leg are not covered, and certificate authentication is classical');
  if (!consensusCrypto && ['full', 'hybrid'].includes(level)) out.push('QC signatures and block seals: size-checked, not cryptographically verified (the ML-DSA half needs the validators\' keys and the exact signed message)');
  out.push('Hashing: Keccak-256, classical, not assessed');
  out.push('NIST ACVP vectors cover ML-DSA-65 and SLH-DSA-SHA2-128s verification only (no ML-KEM or other parameter sets)');
  return out;
}
