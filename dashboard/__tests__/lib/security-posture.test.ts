/**
 * Tests for issue #706 — public network security posture score (0-100) with
 * tier. Pure scoring math from dashboard/lib/security-posture.ts: component
 * sub-scores, weight renormalization when a signal is unavailable, tier
 * boundaries and fleet-signal derivation (CVE registry matching, client
 * diversity, per-family version currency). No DB involved.
 */

import { describe, it, expect } from 'vitest';
import {
  computeSecurityPosture,
  deriveFleetSignals,
  tierForScore,
  scoreCveExposure,
  scoreClientDiversity,
  scoreVersionCurrency,
  scoreConfigDrift,
  scoreActiveAlerts,
  DEFAULT_POSTURE_WEIGHTS,
  type PostureSignals,
} from '@/lib/security-posture';

function cleanSignals(overrides: Partial<PostureSignals> = {}): PostureSignals {
  return {
    totalNodes: 10,
    cve: { nodesAffected: 0, nodesExploitable: 0 },
    clientDiversity: { topClientKey: 'xdc', topClientSharePct: 40 },
    versionCurrency: { latestVersion: 'v2.6.8', nodesOnLatest: 10 },
    configDrift: { nodesDrifted: 0 },
    activeAlerts: { critical: 0, warning: 0 },
    ...overrides,
  };
}

describe('tierForScore (#706)', () => {
  it('classifies the five tiers at their boundaries', () => {
    expect(tierForScore(100)).toBe('excellent');
    expect(tierForScore(90)).toBe('excellent');
    expect(tierForScore(89)).toBe('good');
    expect(tierForScore(75)).toBe('good');
    expect(tierForScore(74)).toBe('fair');
    expect(tierForScore(60)).toBe('fair');
    expect(tierForScore(59)).toBe('poor');
    expect(tierForScore(40)).toBe('poor');
    expect(tierForScore(39)).toBe('critical');
    expect(tierForScore(0)).toBe('critical');
  });
});

describe('component scorers (#706)', () => {
  it('gives a clean fleet 100 on every component', () => {
    const signals = cleanSignals();
    expect(scoreCveExposure(signals).score).toBe(100);
    expect(scoreClientDiversity(signals).score).toBe(100);
    expect(scoreVersionCurrency(signals).score).toBe(100);
    expect(scoreConfigDrift(signals).score).toBe(100);
    expect(scoreActiveAlerts(signals).score).toBe(100);
  });

  it('weighs exploitable CVE builds double vs merely affected ones', () => {
    const affectedOnly = scoreCveExposure(
      cleanSignals({ cve: { nodesAffected: 2, nodesExploitable: 0 } }),
    );
    const exploitable = scoreCveExposure(
      cleanSignals({ cve: { nodesAffected: 2, nodesExploitable: 2 } }),
    );
    // 2/10 affected => -10; additionally exploitable => another -10.
    expect(affectedOnly.score).toBe(90);
    expect(exploitable.score).toBe(80);
  });

  it('floors CVE exposure at 0 when the whole fleet runs exploitable builds', () => {
    const component = scoreCveExposure(
      cleanSignals({ cve: { nodesAffected: 10, nodesExploitable: 10 } }),
    );
    expect(component.score).toBe(0);
  });

  it('keeps diversity at 100 up to a 50% top share, then degrades linearly', () => {
    expect(
      scoreClientDiversity(cleanSignals({ clientDiversity: { topClientKey: 'xdc', topClientSharePct: 50 } })).score,
    ).toBe(100);
    expect(
      scoreClientDiversity(cleanSignals({ clientDiversity: { topClientKey: 'xdc', topClientSharePct: 75 } })).score,
    ).toBe(50);
    expect(
      scoreClientDiversity(cleanSignals({ clientDiversity: { topClientKey: 'xdc', topClientSharePct: 100 } })).score,
    ).toBe(0);
  });

  it('deducts 25 points per critical and 5 per warning alert', () => {
    expect(
      scoreActiveAlerts(cleanSignals({ activeAlerts: { critical: 1, warning: 3 } })).score,
    ).toBe(60);
    expect(
      scoreActiveAlerts(cleanSignals({ activeAlerts: { critical: 4, warning: 0 } })).score,
    ).toBe(0);
  });
});

describe('computeSecurityPosture (#706)', () => {
  it('returns score 100 and tier excellent for a clean fleet', () => {
    const posture = computeSecurityPosture(cleanSignals());
    expect(posture.score).toBe(100);
    expect(posture.tier).toBe('excellent');
    expect(posture.totalNodes).toBe(10);
  });

  it('weights the components per DEFAULT_POSTURE_WEIGHTS', () => {
    // Only version currency is degraded: 5/10 on latest => 50.
    const posture = computeSecurityPosture(
      cleanSignals({ versionCurrency: { latestVersion: 'v2.6.8', nodesOnLatest: 5 } }),
    );
    // (100*30 + 100*20 + 50*15 + 100*15 + 100*20) / 100 = 92.5 => 93 (rounded)
    expect(posture.score).toBe(93);
    expect(posture.tier).toBe('excellent');
  });

  it('redistributes weight when a signal is unavailable', () => {
    const full = computeSecurityPosture(cleanSignals({ configDrift: { nodesDrifted: 5 } }));
    // Drift component at 50 with weight 15: (100*85 + 50*15)/100 = 92.5 => 93
    expect(full.score).toBe(93);

    const withoutDrift = computeSecurityPosture(cleanSignals({ configDrift: null }));
    expect(withoutDrift.components.configDrift.available).toBe(false);
    expect(withoutDrift.components.configDrift.score).toBeNull();
    // Remaining components all 100 => renormalized score stays 100.
    expect(withoutDrift.score).toBe(100);
  });

  it('returns score null and tier unknown for an empty fleet', () => {
    const posture = computeSecurityPosture(cleanSignals({ totalNodes: 0 }));
    expect(posture.score).toBeNull();
    expect(posture.tier).toBe('unknown');
  });

  it('drops into the critical tier on a badly exposed fleet', () => {
    const posture = computeSecurityPosture(
      cleanSignals({
        cve: { nodesAffected: 8, nodesExploitable: 8 }, // 20
        clientDiversity: { topClientKey: 'geth', topClientSharePct: 95 }, // 10
        versionCurrency: { latestVersion: 'v2.6.8', nodesOnLatest: 2 }, // 20
        configDrift: { nodesDrifted: 6 }, // 40
        activeAlerts: { critical: 2, warning: 2 }, // 40
      }),
    );
    // (20*30 + 10*20 + 20*15 + 40*15 + 40*20)/100 = 25
    expect(posture.score).toBe(25);
    expect(posture.tier).toBe('critical');
  });

  it('honours the default weights summing to 100', () => {
    const total = Object.values(DEFAULT_POSTURE_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(total).toBe(100);
  });
});

describe('deriveFleetSignals (#706)', () => {
  it('counts CVE matches against the registry per node', () => {
    const signals = deriveFleetSignals([
      { nodeId: 'a', clientType: null, clientVersion: 'Geth/v1.10.5-stable/linux-amd64/go1.16' },
      { nodeId: 'b', clientType: null, clientVersion: 'XDC/node/v2.6.8-stable/linux-amd64/go1.21.5' },
    ]);
    expect(signals.totalNodes).toBe(2);
    expect(signals.cve?.nodesAffected).toBe(1);
    expect(signals.cve?.nodesExploitable).toBe(1);
  });

  it('reports the dominant client family and its share', () => {
    const signals = deriveFleetSignals([
      { nodeId: 'a', clientType: null, clientVersion: 'XDC/n1/v2.6.8-stable/linux-amd64/go1.21.5' },
      { nodeId: 'b', clientType: null, clientVersion: 'XDC/n2/v2.6.8-stable/linux-amd64/go1.21.5' },
      { nodeId: 'c', clientType: null, clientVersion: 'XDC/n3/v2.6.7-stable/linux-amd64/go1.21.5' },
      { nodeId: 'd', clientType: null, clientVersion: 'erigon/3.5.2/darwin-arm64/go1.25.7' },
    ]);
    expect(signals.clientDiversity?.topClientKey).toBe('xdc');
    expect(signals.clientDiversity?.topClientSharePct).toBe(75);
  });

  it('measures version currency per client family, not across families', () => {
    const signals = deriveFleetSignals([
      { nodeId: 'a', clientType: null, clientVersion: 'XDC/n1/v2.6.8-stable/linux-amd64/go1.21.5' },
      { nodeId: 'b', clientType: null, clientVersion: 'XDC/n2/v2.6.7-stable/linux-amd64/go1.21.5' },
      // Erigon is the only node of its family — it IS its family's latest.
      { nodeId: 'c', clientType: null, clientVersion: 'erigon/3.5.2/darwin-arm64/go1.25.7' },
    ]);
    expect(signals.versionCurrency?.latestVersion).toBe('v3.5.2');
    expect(signals.versionCurrency?.nodesOnLatest).toBe(2);
  });

  it('handles nodes with unparseable versions without crashing', () => {
    const signals = deriveFleetSignals([
      { nodeId: 'a', clientType: null, clientVersion: null },
      { nodeId: 'b', clientType: null, clientVersion: 'garbage-string' },
    ]);
    expect(signals.totalNodes).toBe(2);
    expect(signals.cve?.nodesAffected).toBe(0);
    expect(signals.versionCurrency?.nodesOnLatest).toBe(0);
  });
});
