/**
 * Signature schemes of the XDC PQ signature networks 5052-5059, side by side, plus the classical ECDSA baseline.
 * One data file, no runtime dependency on the monitoring host. Facts: labs/pq/signet/README.md,
 * labs/pq/profile-smoke/BYTE-BUDGET.md and docs/pq/qc-size-decision.md in github.com/xOneSH/xOneRS.
 * Live panels and the 4-validator sample refresh on https://live.xone.sh/5052/compare (this file is a dated snapshot).
 *
 * Projection (arithmetic, not measured): QC bytes = signers x item + 100 B overhead, where item = signature + ECDSA half
 * (65 B) + 3 B RLP prefix, at 108 validators, 2 s blocks (43,200 per day), empty blocks, one copy, no compression.
 * That is the consensus overhead floor, not total chain growth.
 */
export const SIGNERS = 108;
export const BLOCKS_PER_DAY = 43_200;
const OVERHEAD = 100;

export interface PqSignatureRow {
  id: number | null;           // null = the classical baseline (no network)
  name: string;
  scheme: string;
  signs: string;
  activeFrom: string;
  sigBytes: string;            // signature / public key
  item: number;                // bytes per QC item (pair item + 3 B RLP prefix)
  itemAfter?: { item: number; from: string };   // 5058: SLH-DSA votes after the backup switch
  standard: string;
  /** Sample on 4 validators, 14 Dec 2026 01:07 UTC: average block size over the last hour and the block time then. */
  measured?: { avgBlockBytes: number; blockTimeS: number; note?: string };
}

export const MEASURED_AT = '14 Dec 2026, 01:07 UTC';

export const PQ_SIGNATURE_ROWS: PqSignatureRow[] = [
  { id: 5052, name: 'leanxmss', scheme: 'ECDSA + leanXMSS hybrid (hash-based, stateful)', signs: 'Seals, votes, timeouts (accounts stay ECDSA)',
    activeFrom: 'XDPoS V2 from block 901 (switch block 900)', sigBytes: '1,894 / 36', item: 1962,
    standard: 'Not a NIST standard (Ethereum lean-spec research scheme); 1.2 M one-time leaves', measured: { avgBlockBytes: 8478, blockTimeS: 2 } },
  { id: 5053, name: 'falcon512', scheme: 'ECDSA + Falcon-512 hybrid (lattice, stateless)', signs: 'Seals, votes, timeouts (accounts stay ECDSA)',
    activeFrom: 'XDPoS V2 from block 901 (switch block 900)', sigBytes: '666 / 897', item: 734,
    standard: 'NIST category 1; FIPS 206 draft, not final', measured: { avgBlockBytes: 3564, blockTimeS: 2 } },
  { id: 5054, name: 'leansphincs-burn', scheme: 'leanSPHINCS accounts, Ethereum fee rules (EIP-8141 frames)', signs: 'Account frame signatures, verifier 0x81a3; base fee burned. Seals and votes stay ECDSA',
    activeFrom: 'bogotaTime, about block 2,000', sigBytes: '5,646 / 36 (provisional; EIP-8504 draft quotes 7,740)', item: 67,
    standard: 'Not a NIST standard (EIP-8141 / EIP-8504 drafts)', measured: { avgBlockBytes: 892, blockTimeS: 2 } },
  { id: 5055, name: 'leansphincs-xdc', scheme: 'leanSPHINCS accounts, XDC fee rules (EIP-8141 frames)', signs: 'Account frame signatures, verifier 0x81a3; whole fee to the coinbase owner. Seals and votes stay ECDSA',
    activeFrom: 'bogotaTime, about block 2,000', sigBytes: '5,646 / 36 (provisional; EIP-8504 draft quotes 7,740)', item: 67,
    standard: 'Not a NIST standard (EIP-8141 / EIP-8504 drafts)', measured: { avgBlockBytes: 892, blockTimeS: 2 } },
  { id: 5056, name: 'mldsa44', scheme: 'ML-DSA-44 accounts on ECDSA + ML-DSA-65 consensus (lattice)', signs: 'Seals, votes, timeouts: ECDSA + ML-DSA-65. Accounts: type 0x50, ML-DSA-44 (0x0008)',
    activeFrom: 'Consensus from first epoch switch at or after block 2,700; accounts from block 1,802', sigBytes: 'Consensus 3,309 / 1,952; accounts 2,420 / 1,312', item: 3377,
    standard: 'FIPS 204 final. ML-DSA-65 category 3, ML-DSA-44 category 2', measured: { avgBlockBytes: 14085, blockTimeS: 2 } },
  { id: 5057, name: 'mldsa87', scheme: 'ECDSA + ML-DSA-87 hybrid (lattice, stateless)', signs: 'Seals, votes, timeouts: ECDSA + ML-DSA-87. Accounts: ML-DSA-87 (0x0003)',
    activeFrom: 'Consensus from first epoch switch at or after block 2,700; accounts from block 1,802', sigBytes: '4,627 / 2,592', item: 4695,
    standard: 'FIPS 204 final. ML-DSA-87 category 5', measured: { avgBlockBytes: 19408, blockTimeS: 2 } },
  { id: 5058, name: 'slhdsa-backup', scheme: 'ECDSA + ML-DSA-65 hybrid with SLH-DSA-SHA2-128s backup (lattice, then hash-based)', signs: 'ML-DSA-65 votes and seals; from the backup switch, votes and timeouts use SLH-DSA-SHA2-128s (0x0004), seals stay ML-DSA-65',
    activeFrom: 'Consensus from block 2,700; accounts from 1,802; backup switch at block 5,400', sigBytes: 'ML-DSA-65 3,309 / 1,952; SLH-DSA-128s 7,856 / 32', item: 3377, itemAfter: { item: 7923, from: 'block 5,400' },
    standard: 'FIPS 204 (category 3) and FIPS 205 (category 1), both final',
    measured: { avgBlockBytes: 17914, blockTimeS: 7.51, note: 'chain reset recently: the hour includes a slow start' } },
  { id: 5059, name: 'slhdsa', scheme: 'SLH-DSA matrix accounts on ECDSA + ML-DSA-65 consensus', signs: 'Seals, votes, timeouts: ECDSA + ML-DSA-65. Accounts: type 0x50, SLH-DSA 0x0004 and 0x000b to 0x0015 (12 sets)',
    activeFrom: 'Consensus from first epoch switch at or after block 2,700; accounts from block 1,802', sigBytes: 'Consensus 3,309 / 1,952; SLH-DSA-128s 7,856 / 32 (others vary)', item: 3377,
    standard: 'FIPS 204 and FIPS 205 final; SLH-DSA categories 1 to 5 by set', measured: { avgBlockBytes: 14136, blockTimeS: 2 } },
  { id: 5061, name: 'falcon1024', scheme: 'ECDSA + Falcon-1024 hybrid (lattice, stateless)', signs: 'Seals, votes, timeouts (accounts stay ECDSA)',
    activeFrom: 'XDPoS V2 from block 901 (switch block 900)', sigBytes: '1,280 / 1,793', item: 1348,
    standard: 'NIST category 5; FIPS 206 draft, not final',
    measured: { avgBlockBytes: 6020, blockTimeS: 2.04, note: 'sampled 14 Dec 2026 14:22 UTC, 40 blocks' } },
  { id: null, name: 'ECDSA baseline', scheme: 'ECDSA only (classical XDPoS V2)', signs: 'Seals, votes, timeouts, accounts',
    activeFrom: 'Always', sigBytes: '65 / 33', item: 67, standard: 'Not post-quantum' },
];

export const qcBytes = (item: number, signers = SIGNERS) => item * signers + OVERHEAD;
export const perDay = (bytes: number, blocksPerDay = BLOCKS_PER_DAY) => bytes * blocksPerDay;
export const perYear = (bytes: number, blocksPerDay = BLOCKS_PER_DAY) => bytes * blocksPerDay * 365;

export function fmtBytes(b: number): string {
  if (b >= 1e12) return `${(b / 1e12).toFixed(2)} TB`;
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
  if (b >= 1e3) return `${(b / 1e3).toFixed(1)} kB`;
  return `${Math.round(b)} B`;
}

export interface Projection { qc: string; day: string; year: string }
const project = (item: number): Projection => { const q = qcBytes(item); return { qc: fmtBytes(q), day: fmtBytes(perDay(q)), year: fmtBytes(perYear(q)) }; };
export const projectRow = (r: PqSignatureRow) => ({ now: project(r.item), after: r.itemAfter ? project(r.itemAfter.item) : undefined });
export const measuredRow = (r: PqSignatureRow) => {
  if (!r.measured) return undefined;
  const bpd = 86_400 / r.measured.blockTimeS;
  return { avg: r.measured.avgBlockBytes, day: fmtBytes(perDay(r.measured.avgBlockBytes, bpd)), year: fmtBytes(perYear(r.measured.avgBlockBytes, bpd)) };
};
