/**
 * Minimal devp2p discv4 wire protocol for XDC mainnet (issue #489).
 *
 * Pure-TypeScript, zero-dependency implementation of exactly what the P2P
 * census crawler needs:
 *   - keccak-256 (NOT sha3-256 — node:crypto has no keccak)
 *   - secp256k1 ECDSA sign (RFC6979) + public-key recovery
 *   - RLP encode/decode
 *   - discv4 packet framing: hash || signature || type || rlp(payload)
 *   - enode:// URL parsing
 *
 * Scope: ping/pong liveness only. findnode/neighbors (full DHT walk) is
 * intentionally not sent by the crawler — see docs/P2P-CRAWLER.md.
 *
 * Everything coming off the wire is treated as hostile: decode functions
 * validate sizes/structure and throw on anything malformed.
 */

import { createHmac, randomBytes } from 'crypto';

// =============================================================================
// keccak-256
// =============================================================================

const MASK64 = (1n << 64n) - 1n;

const KECCAK_RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rotation offsets r[x][y] flattened with lane index = x + 5*y. */
const KECCAK_ROT: readonly number[] = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

function rotl64(v: bigint, n: number): bigint {
  if (n === 0) return v & MASK64;
  const bn = BigInt(n);
  return ((v << bn) | (v >> (64n - bn))) & MASK64;
}

/** keccak-f[1600] permutation on a 25-lane state (index = x + 5*y). */
function keccakF(state: bigint[]): void {
  const C = new Array<bigint>(5);
  const D = new Array<bigint>(5);
  const B = new Array<bigint>(25);

  for (let round = 0; round < 24; round++) {
    // theta
    for (let x = 0; x < 5; x++) {
      C[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    }
    for (let x = 0; x < 5; x++) {
      D[x] = C[(x + 4) % 5]! ^ rotl64(C[(x + 1) % 5]!, 1);
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] = (state[x + 5 * y]! ^ D[x]!) & MASK64;
      }
    }
    // rho + pi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y]!, KECCAK_ROT[x + 5 * y]!);
      }
    }
    // chi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] =
          (B[x + 5 * y]! ^ ((~B[((x + 1) % 5) + 5 * y]! & MASK64) & B[((x + 2) % 5) + 5 * y]!)) & MASK64;
      }
    }
    // iota
    state[0] = (state[0]! ^ KECCAK_RC[round]!) & MASK64;
  }
}

const KECCAK256_RATE = 136; // bytes (1088-bit rate, 512-bit capacity)

/**
 * keccak-256 digest. This is the original Keccak padding (domain 0x01), not
 * the NIST SHA-3 padding (0x06) exposed by node:crypto's 'sha3-256'.
 */
export function keccak256(data: Buffer | Uint8Array): Buffer {
  const state = new Array<bigint>(25).fill(0n);
  const rate = KECCAK256_RATE;

  // pad10*1 with Keccak domain suffix 0x01
  const padded = Buffer.concat([Buffer.from(data), Buffer.from([0x01])]);
  const padLen = rate - (padded.length % rate);
  const full = Buffer.concat([padded, Buffer.alloc(padLen === rate ? 0 : padLen)]);
  full[full.length - 1] = full[full.length - 1]! | 0x80;

  for (let off = 0; off < full.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) {
        lane = (lane << 8n) | BigInt(full[off + i * 8 + b]!);
      }
      state[i] = (state[i]! ^ lane) & MASK64;
    }
    keccakF(state);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i]!;
    for (let b = 0; b < 8; b++) {
      out[i * 8 + b] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

// =============================================================================
// secp256k1 (minimal: sign + recover, BigInt-based — crawler throughput is fine)
// =============================================================================

const SEC_P = 2n ** 256n - 2n ** 32n - 977n;
const SEC_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SEC_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SEC_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

interface EcPoint {
  x: bigint;
  y: bigint;
}

const G: EcPoint = { x: SEC_GX, y: SEC_GY };

function modP(a: bigint): bigint {
  const r = a % SEC_P;
  return r >= 0n ? r : r + SEC_P;
}

function modN(a: bigint): bigint {
  const r = a % SEC_N;
  return r >= 0n ? r : r + SEC_N;
}

function powMod(base: bigint, exp: bigint, mod: bigint): bigint {
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  let result = 1n;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function invP(a: bigint): bigint {
  return powMod(a, SEC_P - 2n, SEC_P); // Fermat inverse
}

function invN(a: bigint): bigint {
  return powMod(a, SEC_N - 2n, SEC_N);
}

function pointAdd(p: EcPoint | null, q: EcPoint | null): EcPoint | null {
  if (!p) return q;
  if (!q) return p;
  if (p.x === q.x) {
    if (modP(p.y + q.y) === 0n) return null; // P + (-P) = infinity
    // doubling
    const m = modP(3n * p.x * p.x * invP(2n * p.y));
    const x = modP(m * m - 2n * p.x);
    const y = modP(m * (p.x - x) - p.y);
    return { x, y };
  }
  const m = modP((q.y - p.y) * invP(q.x - p.x));
  const x = modP(m * m - p.x - q.x);
  const y = modP(m * (p.x - x) - p.y);
  return { x, y };
}

function pointMul(k: bigint, p: EcPoint = G): EcPoint | null {
  let n = k % SEC_N;
  if (n < 0n) n += SEC_N;
  if (n === 0n) return null;
  let result: EcPoint | null = null;
  let addend: EcPoint | null = p;
  while (n > 0n) {
    if (n & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    n >>= 1n;
  }
  return result;
}

function bigintToBytes32(v: bigint): Buffer {
  return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
}

function bytesToBigint(b: Buffer | Uint8Array): bigint {
  const hex = Buffer.from(b).toString('hex');
  return hex.length === 0 ? 0n : BigInt('0x' + hex);
}

/** RFC6979 deterministic nonce (HMAC-SHA256). */
function deterministicK(privKey: Buffer, msgHash: Buffer, retry: number): bigint {
  let v = Buffer.alloc(32, 0x01);
  let k = Buffer.alloc(32, 0x00);
  const bx = Buffer.concat([privKey, msgHash, retry === 0 ? Buffer.alloc(0) : Buffer.from([retry])]);
  k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x00]), bx])).digest();
  v = createHmac('sha256', k).update(v).digest();
  k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x01]), bx])).digest();
  v = createHmac('sha256', k).update(v).digest();
  for (;;) {
    v = createHmac('sha256', k).update(v).digest();
    const candidate = bytesToBigint(v);
    if (candidate >= 1n && candidate < SEC_N) return candidate;
    k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x00])])).digest();
    v = createHmac('sha256', k).update(v).digest();
  }
}

export interface RecoverableSignature {
  r: bigint;
  s: bigint;
  /** recovery id, 0 or 1 */
  v: number;
}

/** 64-byte uncompressed public key (x||y, no 0x04 prefix) for a private key. */
export function privateKeyToPublicKey(privKey: Buffer): Buffer {
  if (privKey.length !== 32) throw new Error('private key must be 32 bytes');
  const point = pointMul(bytesToBigint(privKey));
  if (!point) throw new Error('invalid private key');
  return Buffer.concat([bigintToBytes32(point.x), bigintToBytes32(point.y)]);
}

/** Generate a random valid private key. */
export function generatePrivateKey(): Buffer {
  for (;;) {
    const key = randomBytes(32);
    const v = bytesToBigint(key);
    if (v >= 1n && v < SEC_N) return key;
  }
}

/** Deterministic (RFC6979) ECDSA over secp256k1 with low-s normalization. */
export function signRecoverable(msgHash: Buffer, privKey: Buffer): RecoverableSignature {
  if (msgHash.length !== 32) throw new Error('message hash must be 32 bytes');
  const d = bytesToBigint(privKey);
  if (d < 1n || d >= SEC_N) throw new Error('invalid private key');
  const z = bytesToBigint(msgHash);

  for (let retry = 0; ; retry++) {
    const k = deterministicK(privKey, msgHash, retry);
    const R = pointMul(k);
    if (!R) continue;
    const r = modN(R.x);
    if (r === 0n) continue;
    let s = modN(invN(k) * (z + r * d));
    if (s === 0n) continue;
    let v = Number(R.y & 1n);
    // low-s normalization (EIP-2 style); recovery id flips with s
    if (s > SEC_N / 2n) {
      s = SEC_N - s;
      v ^= 1;
    }
    return { r, s, v };
  }
}

/** Recover the 64-byte uncompressed public key from a signature. */
export function recoverPublicKey(msgHash: Buffer, sig: RecoverableSignature): Buffer {
  const { r, s, v } = sig;
  if (r < 1n || r >= SEC_N || s < 1n || s >= SEC_N) throw new Error('invalid signature values');
  if (v !== 0 && v !== 1) throw new Error('invalid recovery id');

  // x = r (v in {0,1}, so the r + N case cannot occur: r + N < P would be needed)
  const x = r;
  // y² = x³ + 7 (mod p); p ≡ 3 (mod 4) so sqrt = a^((p+1)/4)
  const alpha = modP(x * x * x + 7n);
  const beta = powMod(alpha, (SEC_P + 1n) / 4n, SEC_P);
  if (modP(beta * beta) !== alpha) throw new Error('signature point not on curve');
  const y = Number(beta & 1n) === v ? beta : SEC_P - beta;
  const R: EcPoint = { x, y };

  const z = bytesToBigint(msgHash);
  // Q = r⁻¹ · (s·R − z·G)
  const sR = pointMul(s, R);
  const zG = pointMul(modN(z), G);
  const negZg: EcPoint | null = zG ? { x: zG.x, y: modP(-zG.y) } : null;
  const sum = pointAdd(sR, negZg);
  if (!sum) throw new Error('failed to recover public key');
  const q = pointMul(invN(r), sum);
  if (!q) throw new Error('failed to recover public key');
  return Buffer.concat([bigintToBytes32(q.x), bigintToBytes32(q.y)]);
}

// =============================================================================
// RLP
// =============================================================================

export type RlpItem = Buffer | number | bigint | RlpItem[];

function numberToBuffer(v: number | bigint): Buffer {
  if (v === 0 || v === 0n) return Buffer.alloc(0);
  if (v < 0) throw new Error('RLP: negative integers not supported');
  let hex = v.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}

function lengthPrefix(offset: number, length: number): Buffer {
  if (length <= 55) return Buffer.from([offset + length]);
  const lenBytes = numberToBuffer(length);
  return Buffer.concat([Buffer.from([offset + 55 + lenBytes.length]), lenBytes]);
}

export function rlpEncode(item: RlpItem): Buffer {
  if (typeof item === 'number' || typeof item === 'bigint') {
    return rlpEncode(numberToBuffer(item));
  }
  if (Buffer.isBuffer(item)) {
    if (item.length === 1 && item[0]! < 0x80) return Buffer.from(item);
    return Buffer.concat([lengthPrefix(0x80, item.length), item]);
  }
  const payload = Buffer.concat(item.map((i) => rlpEncode(i)));
  return Buffer.concat([lengthPrefix(0xc0, payload.length), payload]);
}

interface RlpDecodeResult {
  item: Buffer | RlpItem[];
  rest: Buffer;
}

function readLength(buf: Buffer, offset: number, lenOfLen: number): number {
  if (buf.length < offset + lenOfLen) throw new Error('RLP: length underflow');
  if (buf[offset] === 0) throw new Error('RLP: non-canonical leading zero in length');
  const len = parseInt(buf.subarray(offset, offset + lenOfLen).toString('hex'), 16);
  if (!Number.isSafeInteger(len)) throw new Error('RLP: length too large');
  return len;
}

function rlpDecodeInner(buf: Buffer): RlpDecodeResult {
  if (buf.length === 0) throw new Error('RLP: unexpected end of input');
  const b0 = buf[0]!;
  if (b0 < 0x80) return { item: Buffer.from([b0]), rest: buf.subarray(1) };
  if (b0 <= 0xb7) {
    const len = b0 - 0x80;
    if (buf.length < 1 + len) throw new Error('RLP: short string underflow');
    if (len === 1 && buf[1]! < 0x80) throw new Error('RLP: non-canonical single byte');
    return { item: Buffer.from(buf.subarray(1, 1 + len)), rest: buf.subarray(1 + len) };
  }
  if (b0 <= 0xbf) {
    const lenOfLen = b0 - 0xb7;
    const len = readLength(buf, 1, lenOfLen);
    if (len < 56) throw new Error('RLP: non-canonical long string');
    if (buf.length < 1 + lenOfLen + len) throw new Error('RLP: long string underflow');
    return { item: Buffer.from(buf.subarray(1 + lenOfLen, 1 + lenOfLen + len)), rest: buf.subarray(1 + lenOfLen + len) };
  }
  if (b0 <= 0xf7) {
    const len = b0 - 0xc0;
    if (buf.length < 1 + len) throw new Error('RLP: short list underflow');
    return { item: rlpDecodeList(buf.subarray(1, 1 + len)), rest: buf.subarray(1 + len) };
  }
  const lenOfLen = b0 - 0xf7;
  const len = readLength(buf, 1, lenOfLen);
  if (len < 56) throw new Error('RLP: non-canonical long list');
  if (buf.length < 1 + lenOfLen + len) throw new Error('RLP: long list underflow');
  return { item: rlpDecodeList(buf.subarray(1 + lenOfLen, 1 + lenOfLen + len)), rest: buf.subarray(1 + lenOfLen + len) };
}

function rlpDecodeList(payload: Buffer): RlpItem[] {
  const items: RlpItem[] = [];
  let rest = payload;
  while (rest.length > 0) {
    const decoded = rlpDecodeInner(rest);
    items.push(decoded.item as RlpItem);
    rest = decoded.rest;
  }
  return items;
}

/** Decode a buffer that must contain exactly one RLP item. */
export function rlpDecode(buf: Buffer): Buffer | RlpItem[] {
  // discv4 packets are capped at 1280 bytes — refuse anything absurd.
  if (buf.length > 2048) throw new Error('RLP: input too large');
  const { item, rest } = rlpDecodeInner(buf);
  if (rest.length !== 0) throw new Error('RLP: trailing bytes');
  return item;
}

/** Decode an RLP item that must be a scalar into a non-negative integer. */
export function rlpToInt(item: unknown): number {
  if (!Buffer.isBuffer(item)) throw new Error('RLP: expected scalar');
  if (item.length === 0) return 0;
  if (item.length > 8) throw new Error('RLP: integer too large');
  return parseInt(item.toString('hex'), 16);
}

// =============================================================================
// enode:// URLs
// =============================================================================

export interface EnodeAddress {
  /** 128-hex-char node id (uncompressed pubkey without 0x04 prefix). */
  nodeId: string;
  ip: string;
  udpPort: number;
  tcpPort: number;
}

export function parseEnode(url: string): EnodeAddress {
  const m = url.match(
    /^enode:\/\/([0-9a-fA-F]{128})@(\[[0-9a-fA-F:]+\]|[0-9a-zA-Z.-]+):(\d+)(?:\?discport=(\d+))?$/,
  );
  if (!m) throw new Error(`invalid enode URL: ${url.slice(0, 60)}`);
  const tcpPort = parseInt(m[3]!, 10);
  const udpPort = m[4] ? parseInt(m[4], 10) : tcpPort;
  if (tcpPort < 1 || tcpPort > 65535 || udpPort < 1 || udpPort > 65535) {
    throw new Error('enode port out of range');
  }
  return {
    nodeId: m[1]!.toLowerCase(),
    ip: m[2]!.replace(/^\[|\]$/g, ''),
    tcpPort,
    udpPort,
  };
}

/** IPv4 → 4 bytes, IPv6 → 16 bytes. Throws on anything else. */
export function ipToBytes(ip: string): Buffer {
  if (ip.includes(':')) {
    // IPv6 — expand :: then parse 8 groups of 16 bits
    const sides = ip.split('::');
    if (sides.length > 2) throw new Error(`invalid IPv6 address: ${ip}`);
    const head = sides[0] ? sides[0]!.split(':') : [];
    const tail = sides.length === 2 && sides[1] ? sides[1]!.split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (missing < 0) throw new Error(`invalid IPv6 address: ${ip}`);
    const groups = [...head, ...new Array<string>(missing).fill('0'), ...tail];
    const out = Buffer.alloc(16);
    groups.forEach((g, i) => {
      const v = parseInt(g || '0', 16);
      if (Number.isNaN(v) || v > 0xffff) throw new Error(`invalid IPv6 group: ${g}`);
      out.writeUInt16BE(v, i * 2);
    });
    return out;
  }
  const parts = ip.split('.');
  if (parts.length !== 4) throw new Error(`invalid IPv4 address: ${ip}`);
  const bytes = parts.map((p) => {
    if (!/^\d{1,3}$/.test(p)) throw new Error(`invalid IPv4 address: ${ip}`);
    const v = parseInt(p, 10);
    if (v > 255) throw new Error(`invalid IPv4 address: ${ip}`);
    return v;
  });
  return Buffer.from(bytes);
}

export function bytesToIp(buf: Buffer): string {
  if (buf.length === 4) return Array.from(buf).join('.');
  if (buf.length === 16) {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(buf.readUInt16BE(i).toString(16));
    return groups.join(':');
  }
  throw new Error('invalid IP byte length');
}

// =============================================================================
// discv4 packets
// =============================================================================

export const PACKET_PING = 0x01;
export const PACKET_PONG = 0x02;
export const PACKET_FINDNODE = 0x03;
export const PACKET_NEIGHBORS = 0x04;

const MAX_PACKET_SIZE = 1280; // discv4 spec cap
const DISCV4_VERSION = 4;

export interface Endpoint {
  ip: string;
  udpPort: number;
  tcpPort: number;
}

function encodeEndpoint(ep: Endpoint): RlpItem[] {
  return [ipToBytes(ep.ip), ep.udpPort, ep.tcpPort];
}

function decodeEndpoint(item: unknown): Endpoint {
  if (!Array.isArray(item) || item.length < 3) throw new Error('invalid endpoint');
  const [ip, udp, tcp] = item;
  if (!Buffer.isBuffer(ip)) throw new Error('invalid endpoint ip');
  return { ip: bytesToIp(ip), udpPort: rlpToInt(udp), tcpPort: rlpToInt(tcp) };
}

export interface DecodedPacket {
  type: number;
  /** RLP-decoded payload list. */
  payload: RlpItem[];
  /** Sender's 64-byte public key (recovered from the signature). */
  fromPubKey: Buffer;
  /** keccak256(signature || type || data) — the packet hash. */
  hash: Buffer;
}

/** Encode and sign a discv4 packet. */
export function encodePacket(type: number, payload: RlpItem[], privKey: Buffer): Buffer {
  const data = rlpEncode(payload);
  const typeByte = Buffer.from([type]);
  const sigHash = keccak256(Buffer.concat([typeByte, data]));
  const sig = signRecoverable(sigHash, privKey);
  const sigBytes = Buffer.concat([bigintToBytes32(sig.r), bigintToBytes32(sig.s), Buffer.from([sig.v])]);
  const hash = keccak256(Buffer.concat([sigBytes, typeByte, data]));
  return Buffer.concat([hash, sigBytes, typeByte, data]);
}

/**
 * Decode and verify a discv4 packet. Throws on any malformed or
 * unauthenticated input — callers must treat wire data as hostile.
 */
export function decodePacket(buf: Buffer): DecodedPacket {
  if (buf.length < 32 + 65 + 1 + 1) throw new Error('packet too small');
  if (buf.length > MAX_PACKET_SIZE) throw new Error('packet too large');

  const hash = buf.subarray(0, 32);
  const sigBytes = buf.subarray(32, 97);
  const type = buf[97]!;
  const data = buf.subarray(98);

  const expected = keccak256(buf.subarray(32));
  if (!expected.equals(hash)) throw new Error('packet hash mismatch');

  const sigHash = keccak256(Buffer.concat([Buffer.from([type]), data]));
  const sig: RecoverableSignature = {
    r: bytesToBigint(sigBytes.subarray(0, 32)),
    s: bytesToBigint(sigBytes.subarray(32, 64)),
    v: sigBytes[64]!,
  };
  const fromPubKey = recoverPublicKey(sigHash, sig);

  const payload = rlpDecode(data);
  if (!Array.isArray(payload)) throw new Error('packet payload must be a list');

  return { type, payload, fromPubKey, hash: Buffer.from(hash) };
}

export interface PingMessage {
  version: number;
  from: Endpoint;
  to: Endpoint;
  expiration: number;
}

/** Build a signed ping packet (discv4 version 4). */
export function buildPing(from: Endpoint, to: Endpoint, privKey: Buffer, ttlSeconds = 60): Buffer {
  const expiration = Math.floor(Date.now() / 1000) + ttlSeconds;
  return encodePacket(
    PACKET_PING,
    [DISCV4_VERSION, encodeEndpoint(from), encodeEndpoint(to), expiration],
    privKey,
  );
}

export function parsePing(packet: DecodedPacket): PingMessage {
  if (packet.type !== PACKET_PING) throw new Error('not a ping');
  const [version, from, to, expiration] = packet.payload;
  return {
    version: rlpToInt(version),
    from: decodeEndpoint(from),
    to: decodeEndpoint(to),
    expiration: rlpToInt(expiration),
  };
}

export interface PongMessage {
  to: Endpoint;
  /** Hash of the ping packet this pong answers. */
  pingHash: Buffer;
  expiration: number;
}

export function parsePong(packet: DecodedPacket): PongMessage {
  if (packet.type !== PACKET_PONG) throw new Error('not a pong');
  const [to, pingHash, expiration] = packet.payload;
  if (!Buffer.isBuffer(pingHash) || pingHash.length !== 32) throw new Error('bad pong ping-hash');
  return {
    to: decodeEndpoint(to),
    pingHash: Buffer.from(pingHash),
    expiration: rlpToInt(expiration),
  };
}
