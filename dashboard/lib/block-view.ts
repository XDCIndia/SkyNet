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
