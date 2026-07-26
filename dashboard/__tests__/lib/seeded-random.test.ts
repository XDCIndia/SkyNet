import { describe, it, expect } from 'vitest';
import { seededRandom } from '@/lib/seeded-random';

describe('seededRandom (#462)', () => {
  it('produces the same sequence for the same seed (SSR/CSR determinism)', () => {
    const a = seededRandom('peer-1');
    const b = seededRandom('peer-1');
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    expect(seqA).toEqual(seqB);
  });

  it('produces different sequences for different seeds', () => {
    const a = seededRandom('peer-1');
    const b = seededRandom('peer-2');
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    expect(seqA).not.toEqual(seqB);
  });

  it('always returns values in [0, 1)', () => {
    const rand = seededRandom('range-check');
    for (let i = 0; i < 1000; i++) {
      const v = rand();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('handles an empty seed', () => {
    const rand = seededRandom('');
    const v = rand();
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThan(1);
  });
});
