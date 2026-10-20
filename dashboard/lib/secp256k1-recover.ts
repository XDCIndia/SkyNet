/**
 * EIP-191 personal_sign signer recovery (#1157), built on the audited
 * @noble/curves (secp256k1) and @noble/hashes (keccak_256) packages.
 * Node runtime only: do not import from edge middleware.
 */

import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';

const HALF_N = secp256k1.CURVE.n >> 1n;

/** keccak256("\x19Ethereum Signed Message:\n" + len + message). */
export function personalMessageHash(message: string): Uint8Array {
  const body = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${body.length}`);
  const data = new Uint8Array(prefix.length + body.length);
  data.set(prefix);
  data.set(body, prefix.length);
  return keccak_256(data);
}

/** Lowercase 0x address of an uncompressed public key (65 bytes, 0x04 prefix). */
export function addressFromPublicKey(uncompressed: Uint8Array): string {
  return '0x' + bytesToHex(keccak_256(uncompressed.slice(1)).slice(-20));
}

/**
 * Recover the signer of an EIP-191 personal_sign signature (65-byte hex
 * r || s || v, v = 27/28 or 0/1). Returns the lowercase 0x address (compare
 * case-insensitively), or null when the signature is malformed, has a high s
 * (malleable twin), or does not recover to a valid key.
 */
export function recoverPersonalSigner(message: string, signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  try {
    const bytes = hexToBytes(signature.slice(2));
    let v = bytes[64]!;
    if (v >= 27) v -= 27;
    if (v !== 0 && v !== 1) return null;
    const sig = secp256k1.Signature.fromCompact(bytes.slice(0, 64));
    if (sig.s > HALF_N) return null;
    const pub = sig.addRecoveryBit(v).recoverPublicKey(personalMessageHash(message));
    return addressFromPublicKey(pub.toRawBytes(false));
  } catch {
    return null;
  }
}
