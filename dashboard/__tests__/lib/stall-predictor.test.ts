/**
 * Unit tests for lib/stall-predictor.ts (#478)
 *
 * All scenarios run on synthetic time series — no database involved.
 * Sample cadence mirrors the live agents: one sample every 30s.
 */

import { describe, it, expect } from 'vitest';
import {
  assessStallRisk,
  blockAdvanceRatePerMin,
  median,
  STALL_FLOOR_RATE_PER_MIN,
  type MetricSample,
} from '@/lib/stall-predictor';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000; // fixed evaluation instant for determinism

/**
 * Build a 2h series (30s cadence) where the instantaneous block-advance
 * rate (blocks/min) follows `rateAt(f)` with f ∈ [0, 1], 0 = 2h ago.
 */
function makeSeries(
  rateAt: (f: number) => number,
  opts: { peers?: (f: number) => number; durationMs?: number } = {}
): MetricSample[] {
  const durationMs = opts.durationMs ?? 2 * HOUR;
  const stepMs = 30_000;
  const start = NOW - durationMs;
  const samples: MetricSample[] = [];
  // Accumulate the exact fractional height and round only for storage, so
  // long-run rates stay accurate even when the rate dips below 1 block/sample.
  let heightExact = 1_000_000;
  for (let t = start; t <= NOW; t += stepMs) {
    const f = (t - start) / durationMs;
    heightExact += rateAt(f) * (stepMs / MIN);
    samples.push({
      collectedAt: t,
      blockHeight: Math.round(heightExact),
      peerCount: opts.peers ? opts.peers(f) : null,
    });
  }
  return samples;
}

const FLEET_HEALTHY = 4; // fleet median blocks/min while peers advance

describe('median', () => {
  it('handles odd/even/empty lists', () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe('blockAdvanceRatePerMin', () => {
  it('returns null with fewer than 2 samples in the window', () => {
    const samples = makeSeries(() => 4);
    expect(blockAdvanceRatePerMin(samples, NOW - 10_000, NOW)).toBeNull();
  });

  it('measures a steady rate accurately', () => {
    const samples = makeSeries(() => 4);
    const rate = blockAdvanceRatePerMin(samples, NOW - 15 * MIN, NOW);
    expect(rate).not.toBeNull();
    expect(rate!).toBeGreaterThan(3.5);
    expect(rate!).toBeLessThan(4.5);
  });

  it('clamps negative rates (re-org / bad report) to zero', () => {
    const samples: MetricSample[] = [
      { collectedAt: NOW - 10 * MIN, blockHeight: 1000 },
      { collectedAt: NOW - 5 * MIN, blockHeight: 900 },
      { collectedAt: NOW, blockHeight: 800 },
    ];
    expect(blockAdvanceRatePerMin(samples, NOW - 15 * MIN, NOW)).toBe(0);
  });
});

describe('assessStallRisk', () => {
  it('reports none for a steadily advancing node', () => {
    const samples = makeSeries(() => 4);
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('none');
    expect(a.etaMinutes).toBeNull();
    expect(a.currentRatePerMin).toBeGreaterThan(3.5);
    expect(a.reasonCodes).toEqual([]);
  });

  it('flags predicted when the rate decays toward zero while peers advance', () => {
    // Linear decay 4/min → 0/min over 2h
    const samples = makeSeries(f => Math.max(0, 4 * (1 - f)));
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('predicted');
    expect(a.etaMinutes).not.toBeNull();
    expect(a.etaMinutes!).toBeLessThanOrEqual(120);
    expect(a.rateDecayPerHour).toBeLessThan(0);
    expect(a.reasonCodes).toContain('block_rate_decay');
    expect(a.reasonCodes).toContain('stall_eta');
    expect(a.confidence).toBeGreaterThan(0.5);
    expect(a.peersAdvancing).toBe(true);
  });

  it('flags watch for mild decay that does not yet meet the predicted bar', () => {
    // Decay 4/min → ~0.8/min: ratio vs baseline lands between 0.2 and 0.5
    const samples = makeSeries(f => 4 - 3.2 * f);
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('watch');
    expect(a.reasonCodes).toContain('block_rate_decay');
  });

  it('suppresses the flag when the fleet is not advancing (network-wide lull)', () => {
    const samples = makeSeries(f => Math.max(0, 4 * (1 - f)));
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: 0.05 });
    expect(a.level).toBe('none');
    expect(a.reasonCodes).toContain('fleet_not_advancing');
    expect(a.peersAdvancing).toBe(false);
  });

  it('treats an already-stalled node as already_stalled, not a prediction', () => {
    const samples = makeSeries(() => 0);
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('none');
    expect(a.reasonCodes).toContain('already_stalled');
    expect(a.currentRatePerMin).toBeLessThanOrEqual(STALL_FLOOR_RATE_PER_MIN);
  });

  it('returns insufficient_data when there are too few samples', () => {
    const samples: MetricSample[] = [
      { collectedAt: NOW - MIN, blockHeight: 100 },
      { collectedAt: NOW, blockHeight: 101 },
    ];
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('none');
    expect(a.reasonCodes).toContain('insufficient_data');
  });

  it('adds peer_count_decay as a corroborating reason when peers drain', () => {
    const samples = makeSeries(
      f => Math.max(0, 4 * (1 - f)),
      { peers: f => Math.round(20 * (1 - f) + 2) }
    );
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('predicted');
    expect(a.reasonCodes).toContain('peer_count_decay');
  });

  it('does not flag a node whose rate dipped but recovered', () => {
    // V-shape: 4 → 1.5 → 4
    const samples = makeSeries(f => (f < 0.5 ? 4 - 5 * f : 1.5 + 5 * (f - 0.5)));
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('none');
  });

  it('honours a custom ETA horizon', () => {
    const samples = makeSeries(f => 4 - 3.2 * f); // decay scenario, ETA ~30-40 min
    const strict = assessStallRisk(samples, {
      now: NOW,
      fleetMedianRatePerMin: FLEET_HEALTHY,
      predictedEtaMinutes: 10,
      predictedDecayRatio: 0.4, // strong decay, but ETA exceeds the 10-min horizon
    });
    expect(strict.level).toBe('watch');
    expect(strict.etaMinutes).not.toBeNull();
    expect(strict.etaMinutes!).toBeGreaterThan(10);
  });

  it('skips samples with null block heights', () => {
    const samples = makeSeries(() => 4);
    for (let i = 0; i < samples.length; i += 3) {
      const s = samples[i]!;
      samples[i] = { collectedAt: s.collectedAt, blockHeight: null, peerCount: s.peerCount };
    }
    const a = assessStallRisk(samples, { now: NOW, fleetMedianRatePerMin: FLEET_HEALTHY });
    expect(a.level).toBe('none');
    expect(a.sampleCount).toBeGreaterThan(0);
  });
});
