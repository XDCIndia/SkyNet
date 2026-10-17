import { describe, it, expect } from 'vitest';
import {
  nakamotoCoefficient,
  giniCoefficient,
  computeConcentration,
  buildStakeDistribution,
  computeCensorshipResistance,
  buildDecentralizationReport,
} from '@/lib/decentralization';

describe('nakamotoCoefficient (#434)', () => {
  it('returns 0 for empty or zero-weight input', () => {
    expect(nakamotoCoefficient([])).toBe(0);
    expect(nakamotoCoefficient([0, 0])).toBe(0);
    expect(nakamotoCoefficient([NaN, -5])).toBe(0);
  });

  it('returns 1 when a single entity exceeds the threshold', () => {
    expect(nakamotoCoefficient([60, 20, 20], 1 / 3)).toBe(1);
  });

  it('counts the minimum entities needed to cross the threshold', () => {
    // 100 equal validators: crossing >1/3 takes 34.
    expect(nakamotoCoefficient(Array(100).fill(1), 1 / 3)).toBe(34);
    // Crossing >2/3 takes 67.
    expect(nakamotoCoefficient(Array(100).fill(1), 2 / 3)).toBe(67);
  });

  it('handles skewed distributions', () => {
    // 30 + 26 = 56 > 33.33… → 2 entities for the 1/3 threshold.
    expect(nakamotoCoefficient([30, 26, 20, 20, 4], 1 / 3)).toBe(2);
    expect(nakamotoCoefficient([10, 10, 10, 70], 1 / 3)).toBe(1);
  });

  it('ignores non-positive and non-finite weights', () => {
    expect(nakamotoCoefficient([40, 0, -1, NaN, 35, 25], 1 / 3)).toBe(1);
  });
});

describe('giniCoefficient (#434)', () => {
  it('returns 0 for empty, single and perfectly equal inputs', () => {
    expect(giniCoefficient([])).toBe(0);
    expect(giniCoefficient([5])).toBe(0);
    expect(giniCoefficient([10, 10, 10, 10])).toBe(0);
  });

  it('approaches 1 for maximally unequal distributions', () => {
    const g = giniCoefficient([1000, 1, 1, 1]);
    expect(g).toBeGreaterThan(0.7);
    expect(g).toBeLessThanOrEqual(1);
  });

  it('computes the textbook value for [1, 2, 3, 4, 5]', () => {
    // G = 2*Σ(i·x_i) / (n·Σx_i) − (n+1)/n = 2*(55)/(5*15) − 6/5 = 0.266…
    expect(giniCoefficient([1, 2, 3, 4, 5])).toBeCloseTo(0.267, 2);
  });

  it('is scale invariant and ignores non-positive values', () => {
    expect(giniCoefficient([2, 4, 6, 8, 10])).toBe(giniCoefficient([1, 2, 3, 4, 5]));
    expect(giniCoefficient([1, 2, 3, 4, 5, 0, -3, NaN])).toBe(giniCoefficient([1, 2, 3, 4, 5]));
  });
});

describe('computeConcentration (#434)', () => {
  it('buckets keys, computes shares and HHI', () => {
    const report = computeConcentration(['US', 'US', 'DE', 'SG', null]);
    expect(report.total).toBe(5);
    expect(report.uniqueKeys).toBe(4); // null → 'Unknown'
    expect(report.entries[0]).toEqual({ key: 'US', count: 2, share: 0.4 });
    // HHI = 0.4² + 0.2² + 0.2² + 0.2² = 0.28 → high
    expect(report.hhi).toBeCloseTo(0.28, 3);
    expect(report.level).toBe('high');
    expect(report.top?.key).toBe('US');
  });

  it('classifies moderate and low concentration bands', () => {
    // Even split over 5 keys: HHI = 0.2 → moderate.
    const moderate = computeConcentration(['A', 'B', 'C', 'D', 'E']);
    expect(moderate.hhi).toBeCloseTo(0.2, 3);
    expect(moderate.level).toBe('moderate');
    // Even split over 10 keys: HHI = 0.1 → low.
    const low = computeConcentration(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']);
    expect(low.level).toBe('low');
  });

  it('handles empty input', () => {
    const report = computeConcentration([]);
    expect(report.total).toBe(0);
    expect(report.hhi).toBe(0);
    expect(report.top).toBeNull();
    expect(report.level).toBeNull();
    expect(report.measured).toBe(false);
  });
});

describe('buildStakeDistribution (#434)', () => {
  it('returns null when no usable stake data exists', () => {
    expect(buildStakeDistribution([])).toBeNull();
    expect(buildStakeDistribution([{ address: 'a', stakeXdc: 0 }])).toBeNull();
  });

  it('computes coefficients, gini and top holders', () => {
    const stakes = Array.from({ length: 10 }, (_, i) => ({
      address: `0x${i}`,
      stakeXdc: 100,
    }));
    const dist = buildStakeDistribution(stakes)!;
    expect(dist.masternodeCount).toBe(10);
    expect(dist.totalStakeXdc).toBe(1000);
    expect(dist.nakamotoCoefficient).toBe(4); // >1/3 of 1000
    expect(dist.supermajorityCoefficient).toBe(7); // >2/3
    expect(dist.gini).toBe(0);
    expect(dist.topHolderShare).toBe(0.1);
    expect(dist.topHolders).toHaveLength(5);
  });
});

describe('computeCensorshipResistance (#434)', () => {
  const emptyConcentration = computeConcentration([]);

  it('returns 0 with no data at all', () => {
    const r = computeCensorshipResistance({
      stake: null,
      geo: emptyConcentration,
      isp: emptyConcentration,
      dominantClientShare: null,
    });
    expect(r.score).toBe(0);
    expect(r.components).toEqual({});
  });

  it('scores a healthy network high', () => {
    const stake = buildStakeDistribution(
      Array.from({ length: 90 }, (_, i) => ({ address: `0x${i}`, stakeXdc: 100 }))
    );
    const r = computeCensorshipResistance({
      stake,
      geo: computeConcentration(Array.from({ length: 40 }, (_, i) => `C${i}`)),
      isp: computeConcentration(Array.from({ length: 30 }, (_, i) => `AS${i}`)),
      dominantClientShare: 0.4,
    });
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.components.stakeDistribution).toBe(1);
    expect(r.components.clientDiversity).toBeCloseTo(0.6, 3);
  });

  it('scores a captured network low', () => {
    const stake = buildStakeDistribution([
      { address: '0x1', stakeXdc: 900 },
      { address: '0x2', stakeXdc: 100 },
    ]);
    const r = computeCensorshipResistance({
      stake,
      geo: computeConcentration(Array(50).fill('US')),
      isp: computeConcentration(Array(50).fill('AS1')),
      dominantClientShare: 0.95,
    });
    expect(r.score).toBeLessThanOrEqual(15);
  });

  it('renormalizes weights when a component is missing', () => {
    const withStake = computeCensorshipResistance({
      stake: buildStakeDistribution([{ address: 'a', stakeXdc: 1 }]),
      geo: emptyConcentration,
      isp: emptyConcentration,
      dominantClientShare: null,
    });
    // Only stake components available: score still normalized to 0–100.
    expect(withStake.score).toBeGreaterThan(0);
    expect(withStake.score).toBeLessThanOrEqual(100);
    expect(withStake.components.geoSpread).toBeUndefined();
  });
});

describe('buildDecentralizationReport (#434)', () => {
  it('dedupes peers by enode for geo and ISP concentration', () => {
    const report = buildDecentralizationReport({
      masternodes: [],
      nodes: [],
      peers: [
        { enode: 'e1', country: 'US', asn: 'AS1' },
        { enode: 'e1', country: 'US', asn: 'AS1' }, // same peer via two fleet nodes
        { enode: 'e2', country: 'DE', asn: 'AS2' },
      ],
    });
    expect(report.geo.total).toBe(2);
    expect(report.isp.total).toBe(2);
    expect(report.stake).toBeNull();
  });

  it('aggregates client diversity and flags superminority', () => {
    const report = buildDecentralizationReport({
      masternodes: [],
      nodes: [
        { clientType: 'xdc', clientVersion: 'XDC/v2.7.1/linux-amd64/go1.24' },
        { clientType: 'xdc', clientVersion: 'XDC/v2.7.1/linux-amd64/go1.24' },
        { clientType: 'xdc', clientVersion: 'XDC/v2.7.1/linux-amd64/go1.24' },
        { clientType: 'besu', clientVersion: 'besu/v24.1.0/linux-x86_64/openjdk-java-21' },
      ],
      peers: [],
    });
    expect(report.clients.totalNodes).toBe(4);
    expect(report.clients.dominant?.name).toBe('XDC');
    expect(report.clients.superminority?.name).toBe('XDC');
  });

  it('produces a composite censorship-resistance score', () => {
    const report = buildDecentralizationReport({
      masternodes: Array.from({ length: 10 }, (_, i) => ({ address: `0x${i}`, stakeXdc: 100 })),
      nodes: [
        { clientType: 'xdc', clientVersion: null },
        { clientType: 'besu', clientVersion: null },
      ],
      peers: [
        { enode: 'e1', country: 'US', asn: 'AS1' },
        { enode: 'e2', country: 'DE', asn: 'AS2' },
      ],
    });
    expect(report.censorshipResistance.score).toBeGreaterThan(0);
    expect(report.censorshipResistance.score).toBeLessThanOrEqual(100);
    expect(report.generatedAt).toBeDefined();
  });
});
