import { describe, it, expect } from 'vitest';
import {
  findBlockByTime,
  gweiToWei,
  normalizeAddress,
  weiToGwei,
  weiToXdc,
  xdcToWei,
} from '@/lib/operator-tools';

const EIP55 = '5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'; // EIP-55 spec vector

describe('normalizeAddress', () => {
  it('converts xdc <-> 0x with EIP-55 checksum', () => {
    const a = normalizeAddress(`xdc${EIP55.toLowerCase()}`)!;
    expect(a.hex).toBe(`0x${EIP55}`);
    expect(a.xdc).toBe(`xdc${EIP55}`);
    expect(a.checksumValid).toBe(true);
    expect(normalizeAddress(`0x${EIP55}`)!.checksumValid).toBe(true);
  });
  it('flags a bad mixed-case checksum', () => {
    const bad = `0x${EIP55.replace('A', 'a')}`;
    expect(normalizeAddress(bad)!.checksumValid).toBe(false);
  });
  it('rejects malformed input', () => {
    expect(normalizeAddress('0x123')).toBeNull();
    expect(normalizeAddress('')).toBeNull();
    expect(normalizeAddress(`0x${'g'.repeat(40)}`)).toBeNull();
  });
});

describe('unit conversion (BigInt)', () => {
  it('round-trips without float loss', () => {
    expect(xdcToWei('1.000000000000000001')).toBe(1_000_000_000_000_000_001n);
    expect(weiToXdc(1_000_000_000_000_000_001n)).toBe('1.000000000000000001');
    expect(weiToXdc(0n)).toBe('0');
    expect(weiToGwei(1_500_000_000n)).toBe('1.5');
    expect(gweiToWei('1.5')).toBe(1_500_000_000n);
  });
  it('rejects malformed and over-precise input', () => {
    expect(xdcToWei('1.0000000000000000001')).toBeNull();
    expect(xdcToWei('abc')).toBeNull();
    expect(xdcToWei('-1')).toBeNull();
  });
});

describe('findBlockByTime', () => {
  const ts = async (n: number) => 1000 + n * 2; // 2s blocks from t=1000
  it('returns the nearest block at or before the timestamp', async () => {
    expect(await findBlockByTime(ts, 100, 1011)).toMatchObject({ status: 'found', number: 5 });
    expect(await findBlockByTime(ts, 100, 1010)).toMatchObject({ number: 5 });
  });
  it('reports before range and beyond latest', async () => {
    expect(await findBlockByTime(ts, 100, 999)).toEqual({ status: 'before_range', earliestTimestamp: 1000 });
    expect(await findBlockByTime(ts, 100, 5000)).toMatchObject({ number: 100, beyondLatest: true });
    expect(await findBlockByTime(ts, 100, 1200)).toMatchObject({ number: 100, beyondLatest: false });
  });
});
