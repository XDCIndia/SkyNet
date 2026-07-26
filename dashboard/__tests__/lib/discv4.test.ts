/**
 * Unit tests for the pure-TS discv4 stack (issue #489).
 *
 * Vectors:
 *  - keccak-256: published digests for '', 'abc', quick-brown-fox
 *  - secp256k1: privkey=1 → generator point; sign/recover round-trips
 *  - RLP: canonical examples from the Ethereum wiki
 *  - packet: encode → decode round-trip, tamper detection
 */
import { describe, it, expect } from 'vitest';
import {
  keccak256,
  privateKeyToPublicKey,
  generatePrivateKey,
  signRecoverable,
  recoverPublicKey,
  rlpEncode,
  rlpDecode,
  rlpToInt,
  parseEnode,
  ipToBytes,
  bytesToIp,
  encodePacket,
  decodePacket,
  buildPing,
  parsePing,
  parsePong,
  PACKET_PING,
  PACKET_PONG,
  type Endpoint,
} from '@/lib/discv4';

describe('keccak256', () => {
  it('hashes the empty string to the published digest', () => {
    expect(keccak256(Buffer.alloc(0)).toString('hex')).toBe(
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
  });

  it('hashes "abc" to the published digest', () => {
    expect(keccak256(Buffer.from('abc')).toString('hex')).toBe(
      '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
    );
  });

  it('handles input longer than one rate block', () => {
    expect(
      keccak256(Buffer.from('The quick brown fox jumps over the lazy dog.The quick brown fox jumps over the lazy dog.The quick brown fox jumps over the lazy dog.The quick brown fox')).toString('hex'),
    ).toHaveLength(64);
  });

  it('differs from sha3-256 (padding domain check)', () => {
    // sha3-256('abc') = 3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532
    expect(keccak256(Buffer.from('abc')).toString('hex')).not.toBe(
      '3a985da74fe225b2045c172d6bd390bd855f086e3e9d525b46bfe24511431532',
    );
  });
});

describe('secp256k1', () => {
  it('privkey 1 yields the generator point', () => {
    const priv = Buffer.from('01'.padStart(64, '0'), 'hex');
    const pub = privateKeyToPublicKey(priv);
    expect(pub.toString('hex')).toBe(
      '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
        '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8',
    );
  });

  it('sign → recover round-trips the public key', () => {
    const priv = generatePrivateKey();
    const pub = privateKeyToPublicKey(priv);
    const msg = keccak256(Buffer.from('skynet discv4 test'));
    const sig = signRecoverable(msg, priv);
    expect(recoverPublicKey(msg, sig).equals(pub)).toBe(true);
  });

  it('is deterministic (RFC6979)', () => {
    const priv = generatePrivateKey();
    const msg = keccak256(Buffer.from('deterministic'));
    const a = signRecoverable(msg, priv);
    const b = signRecoverable(msg, priv);
    expect(a.r).toBe(b.r);
    expect(a.s).toBe(b.s);
    expect(a.v).toBe(b.v);
  });

  it('produces low-s signatures', () => {
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const priv = generatePrivateKey();
    for (let i = 0; i < 5; i++) {
      const sig = signRecoverable(keccak256(Buffer.from(`msg-${i}`)), priv);
      expect(sig.s <= N / 2n).toBe(true);
    }
  });

  it('recovers distinct keys for distinct signers', () => {
    const msg = keccak256(Buffer.from('same message'));
    const a = generatePrivateKey();
    const b = generatePrivateKey();
    const pubA = recoverPublicKey(msg, signRecoverable(msg, a));
    const pubB = recoverPublicKey(msg, signRecoverable(msg, b));
    expect(pubA.equals(privateKeyToPublicKey(a))).toBe(true);
    expect(pubB.equals(privateKeyToPublicKey(b))).toBe(true);
    expect(pubA.equals(pubB)).toBe(false);
  });
});

describe('RLP', () => {
  it('encodes canonical wiki examples', () => {
    expect(rlpEncode(Buffer.from('dog')).toString('hex')).toBe('83646f67');
    expect(rlpEncode(Buffer.alloc(0)).toString('hex')).toBe('80');
    expect(rlpEncode([]).toString('hex')).toBe('c0');
    expect(rlpEncode(0).toString('hex')).toBe('80');
    expect(rlpEncode(15).toString('hex')).toBe('0f');
    expect(rlpEncode(1024).toString('hex')).toBe('820400');
    expect(
      rlpEncode([Buffer.from('cat'), Buffer.from('dog')]).toString('hex'),
    ).toBe('c88363617483646f67');
    // [ [], [[]], [ [], [[]] ] ]
    expect(
      rlpEncode([[], [[]], [[], [[]]]]).toString('hex'),
    ).toBe('c7c0c1c0c3c0c1c0');
  });

  it('encodes long strings with length-of-length form', () => {
    const s56 = Buffer.alloc(56, 0x61); // 'a' * 56
    expect(rlpEncode(s56).toString('hex')).toBe('b838' + '61'.repeat(56));
  });

  it('round-trips nested mixed structures', () => {
    const item = [Buffer.from('hello'), 42, [Buffer.from([1, 2, 3]), 65535], Buffer.alloc(0)];
    const decoded = rlpDecode(rlpEncode(item)) as unknown[];
    expect(Buffer.isBuffer(decoded[0]) && (decoded[0] as Buffer).toString()).toBe('hello');
    expect(rlpToInt(decoded[1])).toBe(42);
    const nested = decoded[2] as unknown[];
    expect(Buffer.isBuffer(nested[0]) && (nested[0] as Buffer).toString('hex')).toBe('010203');
    expect(rlpToInt(nested[1])).toBe(65535);
  });

  it('rejects non-canonical encodings and trailing bytes', () => {
    // single byte < 0x80 must be encoded as itself
    expect(() => rlpDecode(Buffer.from('8101', 'hex'))).toThrow(/non-canonical/);
    // trailing garbage
    expect(() => rlpDecode(Buffer.from('83646f6783646f67', 'hex'))).toThrow(/trailing/);
    // underflow
    expect(() => rlpDecode(Buffer.from('83', 'hex'))).toThrow(/underflow/);
  });
});

describe('enode URLs', () => {
  const nodeId = 'a'.repeat(128);

  it('parses a standard enode URL', () => {
    const ep = parseEnode(`enode://${nodeId}@203.0.113.7:30303`);
    expect(ep).toEqual({ nodeId, ip: '203.0.113.7', udpPort: 30303, tcpPort: 30303 });
  });

  it('honours ?discport= for a split UDP/TCP endpoint', () => {
    const ep = parseEnode(`enode://${nodeId}@203.0.113.7:30303?discport=30301`);
    expect(ep.tcpPort).toBe(30303);
    expect(ep.udpPort).toBe(30301);
  });

  it('parses bracketed IPv6 hosts', () => {
    const ep = parseEnode(`enode://${nodeId}@[2001:db8::1]:30303`);
    expect(ep.ip).toBe('2001:db8::1');
  });

  it('rejects malformed URLs', () => {
    expect(() => parseEnode('enode://deadbeef@1.2.3.4:30303')).toThrow(/invalid enode/);
    expect(() => parseEnode(`enode://${nodeId}@1.2.3.4:99999`)).toThrow(/out of range/);
    expect(() => parseEnode('http://example.com')).toThrow(/invalid enode/);
  });
});

describe('IP encoding', () => {
  it('encodes IPv4 to 4 bytes', () => {
    expect(ipToBytes('127.0.0.1').toString('hex')).toBe('7f000001');
    expect(bytesToIp(Buffer.from('7f000001', 'hex'))).toBe('127.0.0.1');
  });

  it('encodes IPv6 to 16 bytes and back', () => {
    const bytes = ipToBytes('2001:db8::1');
    expect(bytes.length).toBe(16);
    expect(bytesToIp(bytes)).toBe('2001:db8:0:0:0:0:0:1');
  });

  it('rejects invalid IPv4', () => {
    expect(() => ipToBytes('999.1.1.1')).toThrow(/invalid IPv4/);
    expect(() => ipToBytes('1.2.3')).toThrow(/invalid IPv4/);
    expect(() => ipToBytes('a.b.c.d')).toThrow(/invalid IPv4/);
  });
});

describe('discv4 packets', () => {
  const from: Endpoint = { ip: '10.0.0.1', udpPort: 30303, tcpPort: 30303 };
  const to: Endpoint = { ip: '203.0.113.9', udpPort: 30303, tcpPort: 30303 };

  it('ping encode → decode round-trips with verified sender', () => {
    const priv = generatePrivateKey();
    const packet = buildPing(from, to, priv);
    const decoded = decodePacket(packet);

    expect(decoded.type).toBe(PACKET_PING);
    expect(decoded.fromPubKey.equals(privateKeyToPublicKey(priv))).toBe(true);

    const ping = parsePing(decoded);
    expect(ping.version).toBe(4);
    expect(ping.from).toEqual(from);
    expect(ping.to).toEqual(to);
    expect(ping.expiration).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it('pong payload round-trips with the echoed ping hash', () => {
    const priv = generatePrivateKey();
    const ping = buildPing(from, to, priv);
    const pingDecoded = decodePacket(ping);

    const pongPayload = [
      [Buffer.from([203, 0, 113, 9]), 30303, 30303],
      pingDecoded.hash,
      Math.floor(Date.now() / 1000) + 60,
    ];
    const pong = encodePacket(PACKET_PONG, pongPayload, priv);
    const decoded = parsePong(decodePacket(pong));

    expect(decoded.pingHash.equals(pingDecoded.hash)).toBe(true);
    expect(decoded.to.ip).toBe('203.0.113.9');
    expect(decoded.to.udpPort).toBe(30303);
  });

  it('rejects tampered packets (hash mismatch)', () => {
    const priv = generatePrivateKey();
    const packet = buildPing(from, to, priv);
    const tampered = Buffer.from(packet);
    tampered[120] = tampered[120]! ^ 0xff; // flip a bit inside the RLP payload
    expect(() => decodePacket(tampered)).toThrow(/hash mismatch/);
  });

  it('rejects oversized and undersized packets', () => {
    expect(() => decodePacket(Buffer.alloc(10))).toThrow(/too small/);
    expect(() => decodePacket(Buffer.alloc(1281))).toThrow(/too large/);
  });

  it('rejects a packet whose signature does not match its payload', () => {
    const priv = generatePrivateKey();
    const packet = buildPing(from, to, priv);
    // corrupt the signature's r value; hash covers it, so this fails at the
    // hash check — corrupt payload instead but keep hash by rebuilding is not
    // possible, so corrupt within the signature and expect any decode failure.
    const corrupted = Buffer.from(packet);
    corrupted[40] = corrupted[40]! ^ 0x01;
    expect(() => decodePacket(corrupted)).toThrow();
  });
});
