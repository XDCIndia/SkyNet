/**
 * XDPoS V2 quorum certificate read from a header's extraData (no RPC beyond
 * eth_getBlockByNumber). Layout: byte 0 = version (2), then
 * rlp([round, [ [hash, round, number], [sig, ...], gapNumber ]]).
 * The QC in block N certifies block N-1. Dependency-free (client + server safe).
 */
export interface QcInfo {
  /** Block the QC certifies (the parent). */
  certifies: number;
  signatures: number;
  /** Byte length of each signature, in order. */
  sigLens: number[];
  /** 65 B = classical ECDSA; 3,374 B = ECDSA 65 B + ML-DSA-65 3,309 B (hybrid). */
  kind: 'ecdsa' | 'hybrid' | 'mixed' | 'unknown';
}

export const ECDSA_SIG = 65;
export const MLDSA65_SIG = 3309;
export const HYBRID_SIG = ECDSA_SIG + MLDSA65_SIG; // 3,374

type Rlp = Uint8Array | Rlp[];

function dec(b: Uint8Array, i: number, depth = 0): [Rlp, number] {
  if (depth > 6 || i >= b.length) throw new Error('rlp');
  const c = b[i]!;
  const span = (start: number, n: number): number => { if (start + n > b.length) throw new Error('rlp'); return start + n; };
  const len = (at: number, l: number): number => { let n = 0; for (let k = 0; k < l; k++) n = n * 256 + b[at + k]!; return n; };
  if (c < 0x80) return [b.subarray(i, i + 1), i + 1];
  if (c < 0xb8) { const n = c - 0x80; return [b.subarray(i + 1, span(i + 1, n)), i + 1 + n]; }
  if (c < 0xc0) { const l = c - 0xb7; const n = len(i + 1, l); return [b.subarray(i + 1 + l, span(i + 1 + l, n)), i + 1 + l + n]; }
  let s: number; let n: number;
  if (c < 0xf8) { n = c - 0xc0; s = i + 1; } else { const l = c - 0xf7; n = len(i + 1, l); s = i + 1 + l; }
  const end = span(s, n);
  const out: Rlp[] = [];
  while (s < end) { const [x, nx] = dec(b, s, depth + 1); out.push(x); s = nx; }
  return [out, end];
}

const toNum = (x: Rlp | undefined): number | null =>
  x instanceof Uint8Array && x.length <= 6 ? x.reduce((a, v) => a * 256 + v, 0) : null;

/** Parse the V2 QC from extraData hex. Returns null for anything else (V1, genesis, malformed). */
export function parseQcFromExtraData(hex: string | null | undefined): QcInfo | null {
  if (!hex || !/^0x([0-9a-fA-F]{2})+$/.test(hex)) return null;
  try {
    const b = Uint8Array.from(hex.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
    if (b[0] !== 2) return null;
    const [top] = dec(b, 1);
    if (!Array.isArray(top) || top.length < 2 || !Array.isArray(top[1])) return null;
    const qc = top[1] as Rlp[];
    const info = qc[0];
    const sigs = qc[1];
    if (!Array.isArray(info) || !Array.isArray(sigs)) return null;
    const certifies = toNum(info[2]);
    if (certifies === null) return null;
    const sigLens = sigs.map((s) => (s instanceof Uint8Array ? s.length : -1));
    const all = (n: number) => sigLens.length > 0 && sigLens.every((l) => l === n);
    const kind: QcInfo['kind'] = all(HYBRID_SIG) ? 'hybrid' : all(ECDSA_SIG) ? 'ecdsa'
      : sigLens.length > 0 && sigLens.every((l) => l === HYBRID_SIG || l === ECDSA_SIG) ? 'mixed' : 'unknown';
    return { certifies, signatures: sigs.length, sigLens, kind };
  } catch { return null; }
}

/** Header round and the round of the block its QC certifies (the parent), from V2 extraData. */
export interface V2Rounds { round: number; qcRound: number }

export function parseV2Rounds(hex: string | null | undefined): V2Rounds | null {
  if (!hex || !/^0x([0-9a-fA-F]{2})+$/.test(hex)) return null;
  try {
    const b = Uint8Array.from(hex.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
    if (b[0] !== 2) return null;
    const [top] = dec(b, 1);
    if (!Array.isArray(top) || top.length < 2 || !Array.isArray(top[1])) return null;
    const info = (top[1] as Rlp[])[0];
    const round = toNum(top[0]);
    const qcRound = Array.isArray(info) ? toNum(info[1]) : null;
    return round === null || qcRound === null ? null : { round, qcRound };
  } catch { return null; }
}

/**
 * XDPoS V2 epoch switch, decided by round (same rule as the reference client's IsEpochSwitch):
 * a block opens an epoch when its parent's round (the QC round) is before the start round of the
 * block's own epoch, start = round - round % epochLength. Timed-out rounds make rounds run ahead of
 * block numbers, so the switch block is usually not a multiple of epochLength.
 */
export function isEpochSwitchByRound(r: V2Rounds, epochLength: number): boolean {
  return r.qcRound < r.round - (r.round % epochLength);
}

/**
 * Human-readable XDPoS V2 extraData: version, header round, the QC (block, round, signature count,
 * size and kind) and the gap number, plus the total size. Null for anything that is not V2.
 * Example: "V2 · round 65,640 · QC block 65,490 (round 65,639) · 5 × 3,374 B hybrid · gap 63,450 · 16,943 B".
 */
export function describeV2ExtraData(hex: string | null | undefined): string | null {
  if (!hex || !/^0x([0-9a-fA-F]{2})+$/.test(hex)) return null;
  try {
    const b = Uint8Array.from(hex.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
    if (b[0] !== 2) return null;
    const [top] = dec(b, 1);
    if (!Array.isArray(top) || top.length < 2 || !Array.isArray(top[1])) return null;
    const round = toNum(top[0]);
    const qc = top[1] as Rlp[];
    const info = qc[0];
    const sigs = qc[1];
    if (round === null || !Array.isArray(info) || !Array.isArray(sigs)) return null;
    const qcBlock = toNum(info[2]);
    const qcRound = toNum(info[1]);
    const gap = toNum(qc[2]);
    if (qcBlock === null || qcRound === null) return null;
    const lens = sigs.map((s) => (s instanceof Uint8Array ? s.length : -1));
    const uniq = [...new Set(lens)];
    const kind = uniq.length === 1 && uniq[0] === HYBRID_SIG ? 'hybrid' : uniq.length === 1 && uniq[0] === ECDSA_SIG ? 'ECDSA' : 'mixed';
    const sigPart = sigs.length === 0 ? 'no signatures'
      : uniq.length === 1 ? `${sigs.length} × ${uniq[0]!.toLocaleString('en-US')} B ${kind}`
      : `${sigs.length} signatures (${lens.map((l) => l.toLocaleString('en-US')).join(', ')} B) ${kind}`;
    const n = (v: number) => v.toLocaleString('en-US');
    return [`V2`, `round ${n(round)}`, `QC block ${n(qcBlock)} (round ${n(qcRound)})`, sigPart,
      gap !== null ? `gap ${n(gap)}` : null, `${n(b.length)} B`].filter(Boolean).join(' · ');
  } catch { return null; }
}
