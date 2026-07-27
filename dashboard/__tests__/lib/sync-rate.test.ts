/**
 * Unit tests for lib/sync-rate.ts (#80)
 *
 * All scenarios run on synthetic time series — no database involved.
 * Sample cadence mirrors the live agents: one sample every 30s.
 */

import { describe, it, expect } from 'vitest';
import {
  computeBlocksPerSec,
  computeEtaSeconds,
  computeSyncRate,
  DEFAULT_RATE_WINDOW_MS,
  MAX_ETA_SECONDS,
  type MetricSample,
} from '@/lib/sync-rate';

const MIN = 60_000;
const NOW = 1_800_000_000_000; // fixed evaluation instant for determinism

/** Build a series of samples advancing at `blocksPerMin` for `count` steps
 *  of `stepMs`, ending at `NOW`. */
function makeSeries(blocksPerMin: number, opts: { count?: number; stepMs?: number; startHeight?: number } = {}): MetricSample[] {
  const stepMs = opts.stepMs ?? 30_000;
  const count = opts.count ?? 30; // 15 min of 30s samples
  const startHeight = opts.startHeight ?? 1_000_000;
  const samples: MetricSample[] = [];
  let heightExact = startHeight;
  for (let i = count - 1; i >= 0; i--) {
    const t = NOW - i * stepMs;
    samples.push({ collectedAt: t, blockHeight: Math.round(heightExact) });
    heightExact += blocksPerMin * (stepMs / MIN);
  }
  return samples;
}

describe('computeBlocksPerSec', () => {
  it('returns a plausible per-second rate for normal progress (units check)', () => {
    // 4 blocks/min == ~0.0667 blocks/sec — this is the case most likely to
    // go wrong via a per-minute/per-second units mixup.
    const samples = makeSeries(4);
    const rate = computeBlocksPerSec(samples, { now: NOW });
    expect(rate).not.toBeNull();
    expect(rate!).toBeGreaterThan(0.06);
    expect(rate!).toBeLessThan(0.07);
  });

  it('is smoothed, not a raw two-point difference (bounded window)', () => {
    // One noisy sample right at the end should not dominate the rate the
    // way a naive last-two-samples diff would.
    const samples = makeSeries(4);
    samples[samples.length - 1]!.blockHeight = samples[samples.length - 1]!.blockHeight! + 500; // spike
    const rate = computeBlocksPerSec(samples, { now: NOW });
    // A naive two-point diff over 30s would read (500+2)/0.5 ≈ 1000+ blocks/min.
    // The smoothed fit should stay far below that.
    expect(rate).not.toBeNull();
    expect(rate! * 60).toBeLessThan(100);
  });

  it('returns null (not 0) with insufficient history', () => {
    const samples: MetricSample[] = [{ collectedAt: NOW, blockHeight: 1_000_000 }];
    expect(computeBlocksPerSec(samples, { now: NOW })).toBeNull();
  });

  it('returns null (not 0) for an empty series', () => {
    expect(computeBlocksPerSec([], { now: NOW })).toBeNull();
  });

  it('clamps a backwards/negative height delta to zero, not negative', () => {
    const samples: MetricSample[] = [
      { collectedAt: NOW - 10 * MIN, blockHeight: 1000 },
      { collectedAt: NOW - 5 * MIN, blockHeight: 900 },
      { collectedAt: NOW, blockHeight: 800 },
    ];
    const rate = computeBlocksPerSec(samples, { now: NOW });
    expect(rate).toBe(0);
  });

  it('respects a bounded lookback window', () => {
    // Fast recent window, but the caller-supplied window is tiny (90s) —
    // only the last few samples should count.
    const samples = makeSeries(4, { count: 60 }); // 30 min of history
    const rate = computeBlocksPerSec(samples, { now: NOW, windowMs: 90_000 });
    expect(rate).not.toBeNull();
    // Still ~4 blocks/min since the rate is steady throughout.
    expect(rate! * 60).toBeGreaterThan(3.5);
    expect(rate! * 60).toBeLessThan(4.5);
  });

  it('exports a sane default window', () => {
    expect(DEFAULT_RATE_WINDOW_MS).toBe(15 * MIN);
  });
});

describe('computeEtaSeconds', () => {
  it('computes a plausible ETA for normal progress', () => {
    // 0.5 blocks/sec, 100 blocks remaining -> 200s
    const eta = computeEtaSeconds(0.5, 1000, 1100);
    expect(eta).toBe(200);
  });

  it('is null when the rate is null (insufficient history)', () => {
    expect(computeEtaSeconds(null, 1000, 1100)).toBeNull();
  });

  it('is null when the rate is exactly zero (stalled)', () => {
    expect(computeEtaSeconds(0, 1000, 1100)).toBeNull();
  });

  it('is null when the rate is negative', () => {
    expect(computeEtaSeconds(-0.1, 1000, 1100)).toBeNull();
  });

  it('is null (never Infinity) when the node is already synced', () => {
    expect(computeEtaSeconds(0.5, 1100, 1100)).toBeNull();
  });

  it('is null (never negative) when the node is ahead of "network" height', () => {
    expect(computeEtaSeconds(0.5, 1200, 1100)).toBeNull();
  });

  it('is null for a rate too close to the stall floor (would be an absurd ETA)', () => {
    // A trickle of a rate over a huge gap would compute to years — not useful.
    const eta = computeEtaSeconds(0.0001, 0, 1_000_000);
    expect(eta).toBeNull();
  });

  it('caps at MAX_ETA_SECONDS — no 40-year ETAs', () => {
    // A rate just above the stall floor but with a massive remaining gap.
    const floorPerSec = 0.05 / 60;
    const justAboveFloor = floorPerSec * 1.5;
    const remaining = justAboveFloor * (MAX_ETA_SECONDS * 10); // way beyond the cap
    const eta = computeEtaSeconds(justAboveFloor, 0, remaining);
    expect(eta).toBeNull();
  });

  it('never returns Infinity', () => {
    const eta = computeEtaSeconds(0, 0, 1_000_000);
    expect(eta).not.toBe(Infinity);
    expect(eta).toBeNull();
  });
});

describe('computeSyncRate', () => {
  it('combines rate + ETA for a syncing node', () => {
    const samples = makeSeries(6); // 0.1 blocks/sec
    const result = computeSyncRate(samples, 1_000_000, 1_000_600, { now: NOW });
    expect(result.blocksPerSec).not.toBeNull();
    expect(result.blocksPerSec!).toBeCloseTo(0.1, 1);
    expect(result.etaSeconds).not.toBeNull();
    // 600 blocks remaining at ~0.1 blocks/sec ~= 6000s
    expect(result.etaSeconds!).toBeGreaterThan(5000);
    expect(result.etaSeconds!).toBeLessThan(7000);
  });

  it('returns nulls for both fields with insufficient history', () => {
    const result = computeSyncRate([{ collectedAt: NOW, blockHeight: 100 }], 100, 200, { now: NOW });
    expect(result.blocksPerSec).toBeNull();
    expect(result.etaSeconds).toBeNull();
  });

  it('returns a zero rate and a null ETA for an already-stalled node with history', () => {
    const samples = makeSeries(0); // flat height the whole window
    const result = computeSyncRate(samples, 1_000_000, 1_000_600, { now: NOW });
    expect(result.blocksPerSec).toBe(0);
    expect(result.etaSeconds).toBeNull();
  });

  it('returns a null ETA (not 0/negative/Infinity) when already synced', () => {
    const samples = makeSeries(4);
    const result = computeSyncRate(samples, 1_000_600, 1_000_600, { now: NOW });
    expect(result.blocksPerSec).not.toBeNull();
    expect(result.etaSeconds).toBeNull();
  });
});
