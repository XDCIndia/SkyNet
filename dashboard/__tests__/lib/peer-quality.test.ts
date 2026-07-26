/**
 * Unit tests for the peer quality scorer (Issue #105).
 * Pure logic — no DOM or rendering required.
 */
import { describe, it, expect } from 'vitest';
import {
  computePeerQualityScore,
  isRecommendedPeer,
  maxEthProtocolVersion,
  RECOMMENDED_PEER_SCORE,
} from '@/lib/peer-quality';

describe('maxEthProtocolVersion', () => {
  it('returns the highest eth/NN version', () => {
    expect(maxEthProtocolVersion(['eth/62', 'eth/63', 'eth/100'])).toBe(100);
    expect(maxEthProtocolVersion(['eth/63'])).toBe(63);
  });

  it('returns 0 for missing or non-eth protocols', () => {
    expect(maxEthProtocolVersion([])).toBe(0);
    expect(maxEthProtocolVersion(undefined)).toBe(0);
    expect(maxEthProtocolVersion(['snap/1', 'unknown'])).toBe(0);
  });
});

describe('computePeerQualityScore', () => {
  it('scores an excellent peer near 100', () => {
    const score = computePeerQualityScore({
      latencyMs: 20,
      protocols: ['eth/100'],
      country: 'DE',
    });
    expect(score).toBe(100);
  });

  it('penalizes high latency', () => {
    const good = computePeerQualityScore({ latencyMs: 30, protocols: ['eth/68'], country: 'US' });
    const bad = computePeerQualityScore({ latencyMs: 500, protocols: ['eth/68'], country: 'US' });
    expect(good).toBeGreaterThan(bad);
    expect(bad).toBe(40);
  });

  it('penalizes legacy protocol versions', () => {
    const modern = computePeerQualityScore({ latencyMs: 30, protocols: ['eth/100'], country: 'US' });
    const legacy = computePeerQualityScore({ latencyMs: 30, protocols: ['eth/62'], country: 'US' });
    expect(modern - legacy).toBe(20);
  });

  it('penalizes unknown latency and geo', () => {
    const score = computePeerQualityScore({ protocols: ['eth/68'], country: 'Unknown' });
    expect(score).toBe(85); // -10 latency unknown, -5 geo unknown
  });

  it('clamps to the 0-100 range', () => {
    const score = computePeerQualityScore({ latencyMs: 10000, protocols: ['eth/62'], country: null });
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(100);
  });
});

describe('isRecommendedPeer', () => {
  it('recommends peers at or above the threshold', () => {
    expect(isRecommendedPeer({ latencyMs: 20, protocols: ['eth/100'], country: 'SG' })).toBe(true);
    expect(
      computePeerQualityScore({ latencyMs: 20, protocols: ['eth/100'], country: 'SG' })
    ).toBeGreaterThanOrEqual(RECOMMENDED_PEER_SCORE);
  });

  it('does not recommend slow legacy peers', () => {
    expect(isRecommendedPeer({ latencyMs: 450, protocols: ['eth/62'], country: 'Unknown' })).toBe(false);
  });
});
