import { describe, it, expect } from 'vitest';
import {
  snappyDecompress,
  decodeRemoteWriteBody,
  RemoteWriteDecodeError,
} from '@/lib/ingest/remote-write';

// ── Minimal snappy (literal-only) + protobuf encoders for fixtures ──────────
// A literal-only stream is valid snappy; the decoder under test additionally
// handles copy elements, which are covered by hand-crafted fixtures below.

function varint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function snappyEncodeLiteral(data: Uint8Array): Uint8Array {
  const out: number[] = [...varint(data.length)];
  let pos = 0;
  while (pos < data.length) {
    const chunk = Math.min(data.length - pos, 60); // keep 1-byte-tag literals
    out.push((chunk - 1) << 2); // literal tag, len-1 < 60
    for (let i = 0; i < chunk; i++) out.push(data[pos + i]!);
    pos += chunk;
  }
  return new Uint8Array(out);
}

function pbKey(field: number, wire: number): number[] {
  return varint((field << 3) | wire);
}

function pbString(field: number, s: string): number[] {
  const bytes = new TextEncoder().encode(s);
  return [...pbKey(field, 2), ...varint(bytes.length), ...bytes];
}

function pbDouble(field: number, v: number): number[] {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, v, true);
  return [...pbKey(field, 1), ...buf];
}

function pbMessage(field: number, payload: number[]): number[] {
  return [...pbKey(field, 2), ...varint(payload.length), ...payload];
}

function encodeLabel(name: string, value: string): number[] {
  return [...pbString(1, name), ...pbString(2, value)];
}

function encodeSample(value: number, timeMs: number): number[] {
  return [...pbDouble(1, value), ...pbKey(2, 0), ...varint(timeMs)];
}

function encodeTimeSeries(name: string, value: number, timeMs: number): number[] {
  return [
    ...pbMessage(1, encodeLabel('__name__', name)),
    ...pbMessage(1, encodeLabel('instance', 'xdc-node-1:9100')),
    ...pbMessage(2, encodeSample(value, timeMs)),
  ];
}

function encodeWriteRequest(series: number[][]): Uint8Array {
  const out: number[] = [];
  for (const ts of series) out.push(...pbMessage(1, ts));
  return new Uint8Array(out);
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('ingest/remote-write snappy (#634)', () => {
  it('decompresses a literal-only stream', () => {
    const data = new TextEncoder().encode('hello skynet remote write');
    expect(new TextDecoder().decode(snappyDecompress(snappyEncodeLiteral(data)))).toBe(
      'hello skynet remote write'
    );
  });

  it('decompresses copy elements (type 1 and type 2)', () => {
    // "abcabc": literal "abc" + copy-2(offset 3, len 3)
    const t2 = new Uint8Array([6, 0x08, 0x61, 0x62, 0x63, 0x0a, 0x03, 0x00]);
    expect(new TextDecoder().decode(snappyDecompress(t2))).toBe('abcabc');
    // "aaaaaaaa": literal "aa" + copy-1(offset 2, len 6)
    const t1 = new Uint8Array([8, 0x04, 0x61, 0x61, 0x09, 0x02]);
    expect(new TextDecoder().decode(snappyDecompress(t1))).toBe('aaaaaaaa');
  });

  it('rejects truncated or corrupt streams', () => {
    expect(() => snappyDecompress(new Uint8Array([]))).toThrow(RemoteWriteDecodeError);
    expect(() => snappyDecompress(new Uint8Array([10, 0x00, 0x61]))).toThrow(
      RemoteWriteDecodeError
    ); // literal overruns input
    // copy before any literal (offset > outPos)
    expect(() => snappyDecompress(new Uint8Array([3, 0x0a, 0x01, 0x00]))).toThrow(
      RemoteWriteDecodeError
    );
  });
});

describe('ingest/remote-write protobuf (#634)', () => {
  it('decodes a WriteRequest into flat samples', () => {
    const body = encodeWriteRequest([
      encodeTimeSeries('chain_head_block', 12345, 1700000000000),
      encodeTimeSeries('p2p_peers', 25, 1700000000000),
    ]);
    const samples = decodeRemoteWriteBody(snappyEncodeLiteral(body));
    expect(samples).toEqual([
      { name: 'chain_head_block', value: 12345, timeMs: 1700000000000 },
      { name: 'p2p_peers', value: 25, timeMs: 1700000000000 },
    ]);
  });

  it('skips series without a __name__ label', () => {
    const ts = [...pbMessage(1, encodeLabel('instance', 'x')), ...pbMessage(2, encodeSample(1, 5))];
    const samples = decodeRemoteWriteBody(snappyEncodeLiteral(encodeWriteRequest([ts])));
    expect(samples).toEqual([]);
  });

  it('rejects garbage bodies', () => {
    expect(() => decodeRemoteWriteBody(new Uint8Array([]))).toThrow(RemoteWriteDecodeError);
    expect(() => decodeRemoteWriteBody(new Uint8Array([0xff, 0xff, 0xff]))).toThrow(
      RemoteWriteDecodeError
    );
  });
});

describe('malformed snappy lengths (#1094)', () => {
  it('rejects a 4-byte literal length that overflows signed int32', () => {
    const bad = Uint8Array.of(0x01, 0xfc, 0xfa, 0xff, 0xff, 0xff);
    expect(() => snappyDecompress(bad)).toThrow(RemoteWriteDecodeError);
    expect(() => decodeRemoteWriteBody(bad)).toThrow(RemoteWriteDecodeError);
  });

  it('rejects a preamble that claims far more than the body could expand to', () => {
    expect(() => decodeRemoteWriteBody(Uint8Array.of(...varint(60 * 1024 * 1024), 0))).toThrow(RemoteWriteDecodeError);
  });
});
