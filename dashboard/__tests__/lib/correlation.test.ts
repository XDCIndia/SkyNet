import { describe, it, expect } from 'vitest';
import { pearson, alignSeries, correlate, averageByTime, normalize } from '@/lib/correlation';

const pts = (vals: number[], offset = 0) =>
  vals.map((value, i) => ({ time: `t${String(i + offset).padStart(3, '0')}`, value }));

describe('correlation (#1130)', () => {
  it('r = 1 for a perfect positive linear relation', () => {
    const { r, n } = pearson([1, 2, 3, 4, 5], [2, 4, 6, 8, 10]);
    expect(r).toBeCloseTo(1, 10);
    expect(n).toBe(5);
  });

  it('r = -1 for a perfect negative linear relation', () => {
    expect(pearson([1, 2, 3, 4], [8, 6, 4, 2]).r).toBeCloseTo(-1, 10);
  });

  it('returns null for a constant series or fewer than 2 samples', () => {
    expect(pearson([3, 3, 3, 3], [1, 2, 3, 4]).r).toBeNull();
    expect(pearson([1, 2, 3, 4], [5, 5, 5, 5]).r).toBeNull();
    expect(pearson([1], [1]).r).toBeNull();
    expect(pearson([], []).n).toBe(0);
  });

  it('drops buckets missing from either series', () => {
    const a = pts([1, 2, 3, 4, 5]);
    const b = pts([20, 40, 60], 1); // t001..t003
    const { x, y, times } = alignSeries(a, b);
    expect(times).toEqual(['t001', 't002', 't003']);
    expect(x).toEqual([2, 3, 4]);
    expect(y).toEqual([20, 40, 60]);
    expect(correlate(a, b)).toEqual({ r: expect.closeTo(1, 10), n: 3 });
  });

  it('averages several rows per bucket and skips non-numeric values', () => {
    const out = averageByTime([
      { time: 'b', value: '4' },
      { time: 'a', value: 1 },
      { time: 'a', value: 3 },
      { time: 'a', value: null },
      { time: 'c', value: 'NaN' },
    ]);
    expect(out).toEqual([
      { time: 'a', value: 2 },
      { time: 'b', value: 4 },
    ]);
  });

  it('normalizes to 0-1 and maps a constant series to 0.5', () => {
    expect(normalize([10, 20, 30])).toEqual([0, 0.5, 1]);
    expect(normalize([7, 7])).toEqual([0.5, 0.5]);
    expect(normalize([])).toEqual([]);
  });
});
