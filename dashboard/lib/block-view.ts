/** Pure helpers for the Blocks view (#1267). */

/** Decode 0x-hex extraData to printable ASCII; null if empty or not mostly printable. */
export function decodeExtraData(hex: string | null | undefined): string | null {
  if (!hex || !/^0x([0-9a-fA-F]{2})+$/.test(hex)) return null;
  const bytes = hex.slice(2).match(/../g)!.map((b) => parseInt(b, 16));
  const printable = bytes.filter((b) => b >= 0x20 && b < 0x7f).length;
  if (printable / bytes.length < 0.8) return null;
  return bytes.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '')).join('');
}

export function fmtKiB(bytes: number | null): string {
  return bytes === null ? '—' : `${(bytes / 1024).toFixed(2)} KiB`;
}

/** Gas usage percent (one decimal) from decimal-string gas values, or null. */
export function gasPct(used: string | null, limit: string | null): string | null {
  if (!used || !limit) return null;
  const l = Number(limit);
  return l > 0 ? `${((Number(used) / l) * 100).toFixed(1)}%` : null;
}

/** #1267: blob count of an EL block (sum of blobVersionedHashes, else blobGasUsed/131072), or null. */
export function blockBlobCount(block: any): number | null {
  if (!block || typeof block !== 'object' || block.blobGasUsed == null) return null; // pre-Cancun: not measured
  if (Array.isArray(block.transactions) && block.transactions.every((t: any) => t && typeof t === 'object')) {
    let n = 0;
    for (const t of block.transactions) if (Array.isArray(t.blobVersionedHashes)) n += t.blobVersionedHashes.length;
    return n <= 32767 ? n : null;
  }
  const g = (/^0x[0-9a-fA-F]+$/.test(String(block.blobGasUsed)) ? parseInt(block.blobGasUsed, 16) : null);
  return g !== null ? Math.floor(g / 131072) : null;
}

export const NOT_REPORTED = 'not reported for this chain';

export interface HeadCell { text: string; title?: string }

type HeadBlockLike = {
  proposer: string | null; txCount: number | null; blobCount: number | null; gasUsed: number | null;
  gasLimit: number | null; sizeBytes: number | null; builder: string | null; blockTime: string | null;
  fromBlock?: { number: number; head: number; fields: string[] } | null;
} | null | undefined;

/**
 * Node explorer head-block cells (Dora order). Unknown values are "—" with a
 * tooltip — never a guessed number.
 */
export function headBlockCells(h: HeadBlockLike, nowMs: number): Record<'time' | 'proposer' | 'txs' | 'gasUsage' | 'builder' | 'gasLimit' | 'size', HeadCell> {
  const na: HeadCell = { text: '—', title: NOT_REPORTED };
  const int = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  let time = na;
  const t = h?.blockTime ? Date.parse(h.blockTime) : NaN;
  if (Number.isFinite(t)) {
    const age = Math.max(0, (nowMs - t) / 1000);
    time = {
      text: age < 60 ? `${Math.floor(age)}s ago` : age < 3600 ? `${Math.floor(age / 60)}m ago` : age < 86400 ? `${Math.floor(age / 3600)}h ago` : `${Math.floor(age / 86400)}d ago`,
      title: new Date(t).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'),
    };
  }
  const tip = (f: string) => h?.fromBlock?.fields.includes(f) ? `from block #${h.fromBlock.number} (head #${h.fromBlock.head} not indexed yet)` : undefined;
  const p = h?.proposer;
  const gu = h?.gasUsed ?? null;
  const gl = h?.gasLimit ?? null;
  return {
    time,
    proposer: p ? { text: p.length > 14 ? `${p.slice(0, 8)}…${p.slice(-4)}` : p, title: tip('proposer') ? `${p} — ${tip('proposer')}` : p } : na,
    txs: h?.txCount == null ? na : { text: `${int(h.txCount)} / ${h.blobCount == null ? '—' : int(h.blobCount)}`, title: tip('blobs') && h.blobCount != null ? `blobs ${tip('blobs')}` : undefined },
    gasUsage: gu == null ? na : { text: gl != null && gl > 0 ? `${int(gu)} (${((gu / gl) * 100).toFixed(1)}%)` : int(gu) },
    builder: h?.builder ? { text: h.builder.trim().slice(0, 24) || '—', title: tip('builder') ?? h.builder } : na,
    gasLimit: gl == null ? na : { text: int(gl) },
    size: h?.sizeBytes == null ? na : { text: `${(h.sizeBytes / 1024).toFixed(1)} KiB`, title: tip('size') },
  };
}
