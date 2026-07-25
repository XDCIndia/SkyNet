import { describe, it, expect } from 'vitest';
import { chainIdForNetwork } from '@/lib/chain-id';

describe('chainIdForNetwork (#544)', () => {
  it('maps known network names', () => {
    expect(chainIdForNetwork('mainnet')).toBe(50);
    expect(chainIdForNetwork('apothem')).toBe(51);
    expect(chainIdForNetwork('devnet')).toBe(5151);
  });

  it('is case/whitespace tolerant', () => {
    expect(chainIdForNetwork(' Mainnet ')).toBe(50);
  });

  it('parses numeric strings', () => {
    expect(chainIdForNetwork('50')).toBe(50);
    expect(chainIdForNetwork('5151')).toBe(5151);
  });

  it('returns undefined for unknown networks — never guesses a chain', () => {
    expect(chainIdForNetwork('resoak')).toBeUndefined();
    expect(chainIdForNetwork('docker')).toBeUndefined();
    expect(chainIdForNetwork('')).toBeUndefined();
    expect(chainIdForNetwork(null)).toBeUndefined();
    expect(chainIdForNetwork(undefined)).toBeUndefined();
  });
});
