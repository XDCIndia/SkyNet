/**
 * EIP-191 personal_sign signer recovery (#1157). No secp256k1 library is
 * installed in the dashboard (only lib/keccak256.ts), so this is a minimal
 * BigInt implementation limited to what verification needs: point
 * multiplication and public-key recovery. Variable-time; it only ever handles
 * public data (message hash, signature), never a secret key.
 * ponytail: affine BigInt math, ~ms per recovery; swap for @noble/curves if
 * signature volume ever matters.
 */

import { keccak256Hex } from './keccak256';

export const P = 2n ** 256n - 2n ** 32n - 977n;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

type Point = { x: bigint; y: bigint } | null; // null = infinity

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

export function modInv(a: bigint, m: bigint): bigint {
  let [old_r, r] = [mod(a, m), m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  return mod(old_s, m);
}

function add(a: Point, b: Point): Point {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x) {
    if (mod(a.y + b.y, P) === 0n) return null;
    const l = mod(3n * a.x * a.x * modInv(2n * a.y, P), P);
    const x = mod(l * l - 2n * a.x, P);
    return { x, y: mod(l * (a.x - x) - a.y, P) };
  }
  const l = mod((b.y - a.y) * modInv(b.x - a.x, P), P);
  const x = mod(l * l - a.x - b.x, P);
  return { x, y: mod(l * (a.x - x) - a.y, P) };
}

export function mul(k: bigint, p: Point): Point {
  let result: Point = null;
  let addend = p;
  let e = mod(k, N);
  while (e > 0n) {
    if (e & 1n) result = add(result, addend);
    addend = add(addend, addend);
    e >>= 1n;
  }
  return result;
}

export const G: Point = { x: GX, y: GY };

const hexToBytes = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const toHex32 = (n: bigint) => n.toString(16).padStart(64, '0');

/** keccak256 of the EIP-191 prefixed message, as a bigint. */
export function personalMessageHash(message: string): bigint {
  const body = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${body.length}`);
  const data = new Uint8Array(prefix.length + body.length);
  data.set(prefix);
  data.set(body, prefix.length);
  return BigInt('0x' + keccak256Hex(data));
}

/** Ethereum address (0x lowercase) of a public key point. */
export function addressFromPoint(q: NonNullable<Point>): string {
  const h = keccak256Hex(hexToBytes(toHex32(q.x) + toHex32(q.y)));
  return '0x' + h.slice(-40);
}

/**
 * Recover the signer of an EIP-191 personal_sign signature (65-byte hex:
 * r || s || v, v = 27/28 or 0/1). Returns the lowercase 0x address, or null
 * when the signature is malformed or does not recover to a valid key.
 */
export function recoverPersonalSigner(message: string, signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  const r = BigInt('0x' + signature.slice(2, 66));
  const s = BigInt('0x' + signature.slice(66, 130));
  let v = parseInt(signature.slice(130, 132), 16);
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  if (r < 1n || r >= N || s < 1n || s >= N) return null;

  // Lift x = r to the curve point R with y parity v.
  const y2 = mod(r ** 3n + 7n, P);
  let y = modPow(y2, (P + 1n) / 4n, P);
  if (mod(y * y, P) !== y2) return null;
  if (Number(y & 1n) !== v) y = P - y;

  const z = personalMessageHash(message);
  const rInv = modInv(r, N);
  // Q = r^-1 (s*R - z*G)
  const sR = mul(s, { x: r, y });
  const zG = mul(z, G);
  const negZG: Point = zG ? { x: zG.x, y: mod(-zG.y, P) } : null;
  const q = mul(rInv, add(sR, negZG));
  return q ? addressFromPoint(q) : null;
}
