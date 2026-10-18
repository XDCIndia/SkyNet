/**
 * lib/ingest/remote-write.ts — Prometheus remote-write decoder (#634)
 *
 * Decodes a Prometheus `remote_write` request body: snappy *block*-format
 * (https://github.com/google/snappy — the raw format, not the framed stream)
 * wrapping a protobuf-encoded `prompb.WriteRequest`. Implemented in pure TS
 * — no native or protobuf dependency vendored into Next.js; the wire surface
 * we need (WriteRequest → TimeSeries → Label/Sample) is four small messages.
 *
 * Everything after decode goes through the curated mapping layer
 * (lib/ingest/metric-map.ts): only whitelisted metric names are stored.
 */

import type { IngestSample } from './metric-map';

export class RemoteWriteDecodeError extends Error {}

// ── Snappy block-format decoder ──────────────────────────────────────────────

function readVarint(buf: Uint8Array, state: { pos: number }): bigint {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (state.pos >= buf.length) throw new RemoteWriteDecodeError('Truncated varint');
    const b = buf[state.pos++]!;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7n;
    if (shift > 63n) throw new RemoteWriteDecodeError('Varint too long');
  }
}

/**
 * Decompress a snappy block-format buffer (raw format with the varint
 * uncompressed-length preamble — exactly what Prometheus remote_write sends).
 */
export function snappyDecompress(buf: Uint8Array): Uint8Array {
  const state = { pos: 0 };
  const expectedLength = Number(readVarint(buf, state));
  if (expectedLength > 64 * 1024 * 1024) {
    throw new RemoteWriteDecodeError('Decompressed size exceeds 64 MiB cap');
  }
  // Snappy's best ratio is ~21.3x (3-byte copy-2 emitting 64 bytes); reject preambles claiming more.
  if (expectedLength > buf.length * 22) {
    throw new RemoteWriteDecodeError('Declared length implausible for compressed size');
  }
  const out = new Uint8Array(expectedLength);
  let outPos = 0;

  while (state.pos < buf.length) {
    const tag = buf[state.pos++]!;
    const type = tag & 0x03;
    if (type === 0) {
      // Literal
      let len = tag >> 2;
      if (len >= 60) {
        const extra = len - 59; // 1..4 little-endian length bytes
        if (state.pos + extra > buf.length) throw new RemoteWriteDecodeError('Truncated literal length');
        len = 0;
        for (let i = 0; i < extra; i++) len += buf[state.pos++]! * 2 ** (8 * i); // unsigned: `<<` goes negative at byte 4
      }
      len += 1;
      if (state.pos + len > buf.length) throw new RemoteWriteDecodeError('Truncated literal');
      if (outPos + len > expectedLength) throw new RemoteWriteDecodeError('Literal overflows output');
      out.set(buf.subarray(state.pos, state.pos + len), outPos);
      state.pos += len;
      outPos += len;
    } else {
      // Copy
      let len: number;
      let offset: number;
      if (type === 1) {
        if (state.pos >= buf.length) throw new RemoteWriteDecodeError('Truncated copy-1');
        len = ((tag >> 2) & 0x07) + 4;
        offset = ((tag >> 5) << 8) | buf[state.pos++]!;
      } else if (type === 2) {
        if (state.pos + 2 > buf.length) throw new RemoteWriteDecodeError('Truncated copy-2');
        len = (tag >> 2) + 1;
        offset = buf[state.pos]! | (buf[state.pos + 1]! << 8);
        state.pos += 2;
      } else {
        if (state.pos + 4 > buf.length) throw new RemoteWriteDecodeError('Truncated copy-4');
        len = (tag >> 2) + 1;
        offset =
          (buf[state.pos]! |
            (buf[state.pos + 1]! << 8) |
            (buf[state.pos + 2]! << 16) |
            (buf[state.pos + 3]! << 24)) >>>
          0;
        state.pos += 4;
      }
      if (offset <= 0 || offset > outPos) throw new RemoteWriteDecodeError('Invalid copy offset');
      if (outPos + len > expectedLength) throw new RemoteWriteDecodeError('Copy overflows output');
      for (let i = 0; i < len; i++) out[outPos] = out[outPos - offset]!, outPos++;
    }
  }

  if (outPos !== expectedLength) throw new RemoteWriteDecodeError('Decompressed length mismatch');
  return out;
}

// ── Minimal protobuf wire reader ─────────────────────────────────────────────

class ProtoReader {
  pos = 0;
  constructor(
    private readonly buf: Uint8Array,
    private readonly end: number = buf.length
  ) {}

  get done(): boolean {
    return this.pos >= this.end;
  }

  varint(): bigint {
    return readVarint(this.buf, this as unknown as { pos: number });
  }

  /** field number + wire type */
  key(): { field: number; wire: number } {
    const k = Number(this.varint());
    return { field: k >>> 3, wire: k & 0x07 };
  }

  bytes(): Uint8Array {
    const len = Number(this.varint());
    if (this.pos + len > this.end) throw new RemoteWriteDecodeError('Truncated length-delimited field');
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new RemoteWriteDecodeError('Truncated double');
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    const v = view.getFloat64(0, true);
    this.pos += 8;
    return v;
  }

  skip(wire: number): void {
    switch (wire) {
      case 0:
        this.varint();
        return;
      case 1:
        this.pos += 8;
        break;
      case 2: {
        const len = Number(this.varint());
        this.pos += len;
        break;
      }
      case 5:
        this.pos += 4;
        break;
      default:
        throw new RemoteWriteDecodeError(`Unsupported wire type ${wire}`);
    }
    if (this.pos > this.end) throw new RemoteWriteDecodeError('Truncated field');
  }
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

// prompb.Label { string name = 1; string value = 2; }
function decodeLabel(buf: Uint8Array): { name: string; value: string } {
  const r = new ProtoReader(buf);
  let name = '';
  let value = '';
  while (!r.done) {
    const { field, wire } = r.key();
    if (field === 1 && wire === 2) name = text(r.bytes());
    else if (field === 2 && wire === 2) value = text(r.bytes());
    else r.skip(wire);
  }
  return { name, value };
}

// prompb.Sample { double value = 1; int64 timestamp = 2; }
function decodeSample(buf: Uint8Array): { value: number; timeMs: number } {
  const r = new ProtoReader(buf);
  let value = NaN;
  let timeMs = 0;
  while (!r.done) {
    const { field, wire } = r.key();
    if (field === 1 && wire === 1) value = r.double();
    else if (field === 2 && wire === 0) timeMs = Number(r.varint());
    else r.skip(wire);
  }
  return { value, timeMs };
}

// prompb.TimeSeries { repeated Label labels = 1; repeated Sample samples = 2; }
function decodeTimeSeries(buf: Uint8Array, out: IngestSample[]): void {
  const r = new ProtoReader(buf);
  let metricName: string | null = null;
  const sampleBufs: Uint8Array[] = [];
  while (!r.done) {
    const { field, wire } = r.key();
    if (field === 1 && wire === 2) {
      const label = decodeLabel(r.bytes());
      if (label.name === '__name__') metricName = label.value;
    } else if (field === 2 && wire === 2) {
      sampleBufs.push(r.bytes());
    } else {
      r.skip(wire);
    }
  }
  if (metricName == null) return; // a series with no __name__ is unmapped by definition
  for (const sb of sampleBufs) {
    const s = decodeSample(sb);
    out.push({ name: metricName, value: s.value, timeMs: s.timeMs || null });
  }
}

/**
 * Decode a snappy-compressed protobuf `prompb.WriteRequest` body into flat
 * samples. Metadata and exemplars are ignored.
 */
export function decodeRemoteWriteBody(compressed: Uint8Array): IngestSample[] {
  if (compressed.length === 0) throw new RemoteWriteDecodeError('Empty body');
  try {
    const buf = snappyDecompress(compressed);
    const r = new ProtoReader(buf);
    const out: IngestSample[] = [];
    while (!r.done) {
      const { field, wire } = r.key();
      // WriteRequest { repeated TimeSeries timeseries = 1; reserved 2; repeated MetricMetadata metadata = 3; }
      if (field === 1 && wire === 2) decodeTimeSeries(r.bytes(), out);
      else r.skip(wire);
    }
    return out;
  } catch (err) {
    if (err instanceof RemoteWriteDecodeError) throw err;
    throw new RemoteWriteDecodeError(`Malformed body: ${err instanceof Error ? err.message : 'decode failed'}`);
  }
}
