import { describe, it, expect } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bytesToHex } from '@noble/hashes/utils';
import {
  addressFromPublicKey,
  personalMessageHash,
  recoverPersonalSigner,
} from '@/lib/secp256k1-recover';

function signWith(priv: Uint8Array, message: string) {
  const sig = secp256k1.sign(personalMessageHash(message), priv, { lowS: true });
  return { sig, hex: (v: number) => `0x${sig.toCompactHex()}${v.toString(16).padStart(2, '0')}` };
}

describe('EIP-191 recovery (#1157)', () => {
  it('recovers a freshly generated keypair (v 27/28 and 0/1)', () => {
    const priv = secp256k1.utils.randomPrivateKey();
    const addr = addressFromPublicKey(secp256k1.getPublicKey(priv, false));
    const { sig, hex } = signWith(priv, 'hello skynet');
    expect(recoverPersonalSigner('hello skynet', hex(27 + sig.recovery))).toBe(addr);
    expect(recoverPersonalSigner('hello skynet', hex(sig.recovery))).toBe(addr);
    // uppercase hex digits are accepted
    const upper = '0x' + hex(27 + sig.recovery).slice(2).toUpperCase();
    expect(recoverPersonalSigner('hello skynet', upper)).toBe(addr);
  });

  it('matches a published external vector (web3.js docs: accounts.sign)', () => {
    const sig =
      '0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c';
    expect(recoverPersonalSigner('Some data', sig)).toBe('0x2c7536e3605d9c16a7a3d7b1898e529396a65c23');
  });

  it('derives the known address for private key 1', () => {
    const priv = new Uint8Array(32);
    priv[31] = 1;
    expect(addressFromPublicKey(secp256k1.getPublicKey(priv, false))).toBe(
      '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf',
    );
  });

  it('does not recover the signer for a different message, tampered sig or wrong v', () => {
    const priv = secp256k1.utils.randomPrivateKey();
    const addr = addressFromPublicKey(secp256k1.getPublicKey(priv, false));
    const { sig, hex } = signWith(priv, 'msg');
    const good = hex(27 + sig.recovery);
    expect(recoverPersonalSigner('msg!', good)).not.toBe(addr);
    const tampered = good.slice(0, 10) + (good[10] === '0' ? '1' : '0') + good.slice(11);
    expect(recoverPersonalSigner('msg', tampered)).not.toBe(addr);
    expect(recoverPersonalSigner('msg', hex(27 + (1 - sig.recovery)))).not.toBe(addr);
    expect(recoverPersonalSigner('msg', hex(29))).toBeNull();
    expect(recoverPersonalSigner('msg', hex(0xff))).toBeNull();
  });

  it('rejects malformed lengths, non-hex and high-s signatures', () => {
    const priv = secp256k1.utils.randomPrivateKey();
    const { sig, hex } = signWith(priv, 'msg');
    const good = hex(27 + sig.recovery);
    expect(recoverPersonalSigner('msg', good.slice(0, -2))).toBeNull();
    expect(recoverPersonalSigner('msg', good + '00')).toBeNull();
    expect(recoverPersonalSigner('msg', '0x' + 'zz'.repeat(65))).toBeNull();
    expect(recoverPersonalSigner('msg', '0x' + '00'.repeat(65))).toBeNull();
    // malleable twin: s' = n - s with the recovery bit flipped
    const r = bytesToHex(sig.toCompactRawBytes().slice(0, 32));
    const sHigh = (secp256k1.CURVE.n - sig.s).toString(16).padStart(64, '0');
    const high = `0x${r}${sHigh}${(27 + (1 - sig.recovery)).toString(16)}`;
    expect(recoverPersonalSigner('msg', high)).toBeNull();
  });
});
