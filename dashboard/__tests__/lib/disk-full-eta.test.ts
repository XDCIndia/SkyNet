/**
 * Unit tests for lib/disk-full-eta.ts (#426, ADR-004)
 *
 * All scenarios run on synthetic time series — no database involved, same
 * approach as __tests__/lib/stall-predictor.test.ts.
 */

import { describe, it, expect } from 'vitest';
import { assessDiskFullEta, type DiskMetricSample } from '@/lib/disk-full-eta';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000; // fixed evaluation instant for determinism

/** Build a series at `stepMs` cadence over `durationMs`, percentAt(f), f∈[0,1] (0 = start of window). */
function makeSeries(
  percentAt: (f: number) => number,
  opts: { durationMs?: number; stepMs?: number } = {}
): DiskMetricSample[] {
  const durationMs = opts.durationMs ?? 6 * HOUR;
  const stepMs = opts.stepMs ?? 30 * MIN;
  const start = NOW - durationMs;
  const samples: DiskMetricSample[] = [];
  for (let t = start; t <= NOW; t += stepMs) {
    const f = (t - start) / durationMs;
    samples.push({ collectedAt: t, diskPercent: percentAt(f) });
  }
  return samples;
}

describe('assessDiskFullEta', () => {
  it('returns insufficient_data when there are too few samples', () => {
    const samples: DiskMetricSample[] = [
      { collectedAt: NOW - 10 * MIN, diskPercent: 50 },
      { collectedAt: NOW - 5 * MIN, diskPercent: 51 },
      { collectedAt: NOW, diskPercent: 52 },
    ];
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('none');
    expect(a.etaHours).toBeNull();
    expect(a.etaMinutes).toBeNull();
    expect(a.reasonCodes).toContain('insufficient_data');
  });

  it('returns insufficient_data when samples do not span enough time', () => {
    // 8 samples, but all within 2 minutes — below the 30-min minSpanMs floor.
    const samples: DiskMetricSample[] = Array.from({ length: 8 }, (_, i) => ({
      collectedAt: NOW - (8 - i) * 15_000,
      diskPercent: 50 + i * 0.01,
    }));
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('none');
    expect(a.etaHours).toBeNull();
    expect(a.reasonCodes).toContain('insufficient_data');
  });

  it('yields no ETA for flat disk usage', () => {
    const samples = makeSeries(() => 62.3); // dead flat
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('none');
    expect(a.etaHours).toBeNull();
    expect(a.etaMinutes).toBeNull();
    expect(a.reasonCodes).toContain('disk_usage_flat');
  });

  it('yields no ETA for falling disk usage (e.g. after a cleanup job)', () => {
    const samples = makeSeries(f => 80 - 20 * f); // 80% -> 60% over 6h
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('none');
    expect(a.etaHours).toBeNull();
    expect(a.slopePctPerHour).toBeLessThan(0);
    expect(a.reasonCodes).toContain('disk_usage_falling');
  });

  it('yields no ETA for a noisy series even if it drifts upward on average', () => {
    // Mean rises gently (~0.3%/h) but large sinusoidal noise dominates — r²
    // should land below the trust threshold.
    const samples = makeSeries(f => 60 + 0.3 * 6 * f + 8 * Math.sin(f * 37));
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('none');
    expect(a.etaHours).toBeNull();
    expect(a.reasonCodes).toContain('noisy_signal');
  });

  it('reports a sane ETA for steadily rising disk usage (watch band)', () => {
    // Hand-computed: 50% -> 56% linearly over 6h => slope = 1%/h exactly,
    // r² = 1 (perfectly linear synthetic series).
    // ETA to 100% = (100 - 56) / 1 = 44h -> beyond the 24h "predicted" band,
    // within the 168h "watch" band.
    const samples = makeSeries(f => 50 + 6 * f);
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('watch');
    expect(a.slopePctPerHour).toBeCloseTo(1, 1);
    expect(a.r2).toBeCloseTo(1, 2);
    expect(a.currentPercent).toBeCloseTo(56, 1);
    expect(a.etaHours).not.toBeNull();
    expect(a.etaHours!).toBeCloseTo(44, 0);
    expect(a.etaMinutes).toBeCloseTo(44 * 60, -1);
    expect(a.reasonCodes).toContain('disk_usage_rising');
    expect(a.confidence).toBeGreaterThan(0.5);
  });

  it('reports a sane ETA for rapidly rising disk usage (predicted band)', () => {
    // Hand-computed: 70% -> 95% linearly over 5h => slope = 5%/h exactly.
    // ETA to 100% = (100 - 95) / 5 = 1h -> within the 24h predicted band.
    const samples = makeSeries(f => 70 + 25 * f, { durationMs: 5 * HOUR });
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('predicted');
    expect(a.slopePctPerHour).toBeCloseTo(5, 1);
    expect(a.etaHours).not.toBeNull();
    expect(a.etaHours!).toBeCloseTo(1, 0);
  });

  it('handles a node already at 100% without dividing by (near) zero', () => {
    const samples = makeSeries(() => 100);
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('predicted');
    expect(a.etaHours).toBe(0);
    expect(a.etaMinutes).toBe(0);
    expect(a.reasonCodes).toContain('disk_full_now');
    expect(a.confidence).toBeGreaterThan(0.9);
  });

  it('handles a node above 100% (e.g. bad agent report) the same as at 100%', () => {
    const samples = makeSeries(() => 100.4);
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('predicted');
    expect(a.etaHours).toBe(0);
  });

  it('honours a custom fullThresholdPct (early warning at 90%)', () => {
    const samples = makeSeries(() => 92);
    const a = assessDiskFullEta(samples, { now: NOW, fullThresholdPct: 90 });
    expect(a.level).toBe('predicted');
    expect(a.etaHours).toBe(0);
  });

  it('skips null diskPercent samples rather than treating them as zero', () => {
    const samples = makeSeries(f => 50 + 6 * f);
    for (let i = 0; i < samples.length; i += 3) {
      samples[i] = { collectedAt: samples[i]!.collectedAt, diskPercent: null };
    }
    const a = assessDiskFullEta(samples, { now: NOW });
    expect(a.level).toBe('watch');
    expect(a.sampleCount).toBeLessThan(samples.length);
  });

  it('respects a shorter window option (only recent samples considered)', () => {
    // Usage was flat for the first 5h then started rising in the last hour.
    const samples = makeSeries(f => (f < 5 / 6 ? 50 : 50 + (f - 5 / 6) * 6 * 30), {
      durationMs: 6 * HOUR,
      stepMs: 5 * MIN,
    });
    const fullWindow = assessDiskFullEta(samples, { now: NOW, windowMs: 6 * HOUR });
    const shortWindow = assessDiskFullEta(samples, { now: NOW, windowMs: 1 * HOUR });
    // Over the full 6h the series looks mostly flat/weak; over the last 1h
    // alone the rise should be clearly detected.
    expect(shortWindow.reasonCodes).toContain('disk_usage_rising');
    expect(fullWindow.windowHours).toBe(6);
    expect(shortWindow.windowHours).toBe(1);
  });
});
