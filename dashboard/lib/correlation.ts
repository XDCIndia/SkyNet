/**
 * Pure helpers for the metric correlation tool (#1130): bucket alignment and
 * Pearson r. No I/O, so it is safe on server and client.
 */

/** Minimum aligned buckets before r is shown (fewer = "insufficient data"). */
export const MIN_CORRELATION_SAMPLES = 10;

export interface SeriesPoint {
  /** Bucket key, e.g. an ISO timestamp. */
  time: string;
  value: number;
}

export interface Correlation {
  /** Pearson r in [-1, 1]; null when n < 2 or either series has zero variance. */
  r: number | null;
  /** Aligned samples used. */
  n: number;
}

/** Mean of `value` per bucket (several rows per bucket, e.g. one per node). Non-finite values are skipped. */
export function averageByTime(rows: Array<{ time: string; value: unknown }>): SeriesPoint[] {
  const acc = new Map<string, { sum: number; count: number }>();
  for (const row of rows) {
    const v = typeof row.value === 'number' ? row.value : parseFloat(String(row.value));
    if (!Number.isFinite(v)) continue;
    const cur = acc.get(row.time) ?? { sum: 0, count: 0 };
    cur.sum += v;
    cur.count += 1;
    acc.set(row.time, cur);
  }
  return [...acc.entries()]
    .map(([time, { sum, count }]) => ({ time, value: sum / count }))
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

/** Keep only buckets present in both series (ordered by time). */
export function alignSeries(a: SeriesPoint[], b: SeriesPoint[]): { x: number[]; y: number[]; times: string[] } {
  const bMap = new Map(b.map((p) => [p.time, p.value]));
  const x: number[] = [];
  const y: number[] = [];
  const times: string[] = [];
  for (const p of a) {
    const other = bMap.get(p.time);
    if (other === undefined) continue;
    x.push(p.value);
    y.push(other);
    times.push(p.time);
  }
  return { x, y, times };
}

/** Pearson correlation of two equal-length arrays. */
export function pearson(x: number[], y: number[]): Correlation {
  const n = Math.min(x.length, y.length);
  if (n < 2) return { r: null, n };
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += x[i]!;
    sy += y[i]!;
  }
  const mx = sx / n;
  const my = sy / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return { r: null, n };
  // Clamp: floating-point error can push |r| a hair past 1.
  return { r: Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy))), n };
}

/** Correlation of two series after bucket alignment. */
export function correlate(a: SeriesPoint[], b: SeriesPoint[]): Correlation {
  const { x, y } = alignSeries(a, b);
  return pearson(x, y);
}

/** Scale to 0–1 for overlaying series with different units; a constant series maps to 0.5. */
export function normalize(values: number[]): number[] {
  if (values.length === 0) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  return values.map((v) => (max === min ? 0.5 : (v - min) / (max - min)));
}
