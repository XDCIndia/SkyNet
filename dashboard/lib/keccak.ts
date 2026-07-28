/**
 * Minimal keccak-256 (Ethereum flavor — pad10*1 with 0x01 domain, NOT SHA3).
 * Used to compute function selectors for governance-contract calldata.
 * No external dependencies.
 */

const MASK64 = (1n << 64n) - 1n;

const RC: bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// Rotation offsets r[x][y]
const ROT: number[][] = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];

function rotl64(v: bigint, n: number): bigint {
  if (n === 0) return v;
  const bn = BigInt(n);
  return ((v << bn) | (v >> (64n - bn))) & MASK64;
}

function keccakF1600(state: bigint[]): void {
  for (let round = 0; round < 24; round++) {
    // θ
    const c: bigint[] = new Array(5).fill(0n);
    for (let x = 0; x < 5; x++) {
      c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    }
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1);
      for (let y = 0; y < 5; y++) {
        state[x + 5 * y] = state[x + 5 * y]! ^ d;
      }
    }

    // ρ + π
    const b: bigint[] = new Array(25).fill(0n);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y]!, ROT[x]![y]!);
      }
    }

    // χ
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        state[x + 5 * y] =
          b[x + 5 * y]! ^ (~b[((x + 1) % 5) + 5 * y]! & b[((x + 2) % 5) + 5 * y]! & MASK64);
      }
    }

    // ι
    state[0] = state[0]! ^ RC[round]!;
  }
}

const RATE_BYTES = 136; // keccak-256 rate = 1088 bits

export function keccak256(data: Uint8Array): Uint8Array {
  const state: bigint[] = new Array(25).fill(0n);

  // Absorb (pad10*1, keccak domain byte 0x01)
  const padded = new Uint8Array(data);
  let offset = 0;

  while (offset < padded.length) {
    const blockSize = Math.min(RATE_BYTES, padded.length - offset);
    const block = new Uint8Array(RATE_BYTES);
    block.set(padded.subarray(offset, offset + blockSize));
    if (blockSize < RATE_BYTES) {
      block[blockSize] = (block[blockSize] ?? 0) | 0x01;
      block[RATE_BYTES - 1] = (block[RATE_BYTES - 1] ?? 0) | 0x80;
    }
    xorBlock(state, block);
    keccakF1600(state);
    offset += blockSize;
  }

  // Handle empty / exact-multiple input: final padding block
  if (padded.length === 0 || padded.length % RATE_BYTES === 0) {
    const block = new Uint8Array(RATE_BYTES);
    block[0] = (block[0] ?? 0) | 0x01;
    block[RATE_BYTES - 1] = (block[RATE_BYTES - 1] ?? 0) | 0x80;
    xorBlock(state, block);
    keccakF1600(state);
  }

  // Squeeze 32 bytes (little-endian lanes)
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i]!;
    for (let j = 0; j < 8; j++) {
      out[i * 8 + j] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

function xorBlock(state: bigint[], block: Uint8Array): void {
  for (let i = 0; i < RATE_BYTES / 8; i++) {
    let lane = 0n;
    for (let j = 7; j >= 0; j--) {
      lane = (lane << 8n) | BigInt(block[i * 8 + j]!);
    }
    state[i] = state[i]! ^ lane;
  }
}

export function keccak256Hex(input: string): string {
  const bytes = keccak256(new TextEncoder().encode(input));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 4-byte function selector for a Solidity signature like "propose(address)". */
export function functionSelector(signature: string): string {
  return '0x' + keccak256Hex(signature).slice(0, 8);
}
