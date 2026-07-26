/**
 * Minimal Keccak-256 (the Ethereum variant — pad10*1 domain 0x01, NOT the
 * final SHA-3's 0x06) for hashing ABI event signatures into topic0 values.
 *
 * The project has no ethers/viem/sha3 dependency and adding one for a single
 * hash function is unjustified, so this is a small self-contained BigInt
 * implementation. Performance is irrelevant here (input is one short ASCII
 * signature per watch); correctness is pinned by known-answer vectors in
 * __tests__/lib/keccak256.test.ts (empty string, Transfer/Approval events).
 */

const MASK64 = (1n << 64n) - 1n;

const ROUND_CONSTANTS: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rotation offsets r[x][y], lane index = x + 5*y. */
const ROTATION_OFFSETS: readonly (readonly number[])[] = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];

function rotl64(v: bigint, n: number): bigint {
  if (n === 0) return v & MASK64;
  return ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK64;
}

function keccakF1600(state: bigint[]): void {
  const c = new Array<bigint>(5);
  const d = new Array<bigint>(5);
  const b = new Array<bigint>(25);

  for (let round = 0; round < 24; round++) {
    // θ (theta)
    for (let x = 0; x < 5; x++) {
      c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    }
    for (let x = 0; x < 5; x++) {
      d[x] = c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1);
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] = (state[x + 5 * y]! ^ d[x]!) & MASK64;
      }
    }

    // ρ (rho) + π (pi): B[y][2x+3y] = rot(A[x][y], r[x][y])
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y]!, ROTATION_OFFSETS[x]![y]!);
      }
    }

    // χ (chi)
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] =
          (b[x + 5 * y]! ^ ((~b[((x + 1) % 5) + 5 * y]! & MASK64) & b[((x + 2) % 5) + 5 * y]!)) & MASK64;
      }
    }

    // ι (iota)
    state[0] = (state[0]! ^ ROUND_CONSTANTS[round]!) & MASK64;
  }
}

const RATE_BYTES = 136; // 1088-bit rate for 256-bit output
const KECCAK_DOMAIN = 0x01; // Keccak pad10*1 domain byte (SHA-3 uses 0x06)

/** Keccak-256 digest of `data`, returned as lowercase hex without 0x. */
export function keccak256Hex(data: Uint8Array): string {
  // pad10*1: append domain byte, zero-fill, set final bit of the last byte
  const paddedLen = Math.ceil((data.length + 1) / RATE_BYTES) * RATE_BYTES;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = (padded[data.length] ?? 0) ^ KECCAK_DOMAIN;
  padded[paddedLen - 1] = (padded[paddedLen - 1] ?? 0) ^ 0x80;

  const state = new Array<bigint>(25).fill(0n);

  // Absorb (single full squeeze block is always enough for a 32-byte digest)
  for (let offset = 0; offset < paddedLen; offset += RATE_BYTES) {
    for (let lane = 0; lane < RATE_BYTES / 8; lane++) {
      let v = 0n;
      const base = offset + lane * 8;
      for (let i = 7; i >= 0; i--) {
        v = (v << 8n) | BigInt(padded[base + i]!); // little-endian lanes
      }
      state[lane] = (state[lane]! ^ v) & MASK64;
    }
    keccakF1600(state);
  }

  // Squeeze the first 32 bytes, little-endian per lane
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number((state[i >> 3]! >> BigInt((i & 7) * 8)) & 0xffn);
  }
  return Array.from(out, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * topic0 for an ABI event signature, e.g.
 *   eventTopic0('Transfer(address,address,uint256)')
 *   → '0xddf252ad…3b3ef'
 * The signature is used verbatim (no whitespace normalisation) — callers
 * validate the shape first.
 */
export function eventTopic0(signature: string): string {
  return `0x${keccak256Hex(new TextEncoder().encode(signature))}`;
}
