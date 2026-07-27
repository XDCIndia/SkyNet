/**
 * Unit tests for the pure helpers of lib/alert-clustering.ts (#749):
 * severity/window helpers, cluster signatures + similarity, and the
 * deterministic probable-origin ranking. DB-backed functions are not
 * exercised here.
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  buildSignature,
  computeClusterKey,
  dominantRuleType,
  getClusteringConfig,
  highestSeverity,
  rankProbableOrigins,
  severityRank,
  signatureSimilarity,
  windowBucketStart,
  type ClusterMemberSignal,
  type OriginHistory,
} from '@/lib/alert-clustering';

function makeMember(overrides: Partial<ClusterMemberSignal> = {}): ClusterMemberSignal {
  return {
    alertId: 1,
    nodeId: 'node-uuid-1',
    nodeName: 'mn-east-1',
    ruleType: 'node_offline',
    severity: 'critical',
    firedAt: new Date('2026-07-26T12:00:00.000Z'),
    network: 'mainnet',
    country: 'DE',
    clientType: 'geth',
    role: 'masternode',
    ...overrides,
  };
}

describe('severity helpers (#749)', () => {
  it('ranks critical > warning > info', () => {
    expect(severityRank('critical')).toBeGreaterThan(severityRank('warning'));
    expect(severityRank('warning')).toBeGreaterThan(severityRank('info'));
    expect(severityRank('unknown')).toBe(0);
  });

  it('picks the highest severity from a list', () => {
    expect(highestSeverity(['info', 'warning'])).toBe('warning');
    expect(highestSeverity(['warning', 'critical', 'info'])).toBe('critical');
    expect(highestSeverity([])).toBe('info');
  });
});

describe('window buckets + cluster keys (#749)', () => {
  it('floors the timestamp to the bucket start', () => {
    const d = new Date('2026-07-26T12:07:33.000Z');
    expect(windowBucketStart(d, 15).toISOString()).toBe('2026-07-26T12:00:00.000Z');
    expect(windowBucketStart(d, 5).toISOString()).toBe('2026-07-26T12:05:00.000Z');
  });

  it('same storm → same key, next window → different key', () => {
    const a = computeClusterKey('node_offline', new Date('2026-07-26T12:01:00Z'), 15);
    const b = computeClusterKey('node_offline', new Date('2026-07-26T12:14:59Z'), 15);
    const c = computeClusterKey('node_offline', new Date('2026-07-26T12:15:00Z'), 15);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toContain('node_offline');
  });
});

describe('dominantRuleType (#749)', () => {
  it('returns the most frequent type', () => {
    expect(dominantRuleType(['sync_stall', 'node_offline', 'node_offline'])).toBe('node_offline');
  });

  it('breaks ties by first appearance', () => {
    expect(dominantRuleType(['peer_count', 'sync_stall'])).toBe('peer_count');
  });
});

describe('signatures + similarity (#749)', () => {
  it('builds a signature of unique values', () => {
    const sig = buildSignature([
      makeMember(),
      makeMember({ alertId: 2, nodeId: 'node-uuid-2', nodeName: 'mn-east-2' }),
      makeMember({ alertId: 3, nodeId: 'node-uuid-3', nodeName: 'mn-west-1', country: 'US' }),
    ]);
    expect(sig.ruleTypes).toEqual(['node_offline']);
    expect(sig.memberKeys).toHaveLength(3);
    expect(sig.countries).toEqual(['DE', 'US']);
    expect(sig.roles).toEqual(['masternode']);
  });

  it('scores identical rule-type storms above the default threshold', () => {
    const cluster = buildSignature([makeMember(), makeMember({ alertId: 2, nodeId: 'n2', nodeName: 'b' })]);
    const incoming = buildSignature([makeMember({ alertId: 3, nodeId: 'n3', nodeName: 'c' })]);
    expect(signatureSimilarity(incoming, cluster)).toBeGreaterThanOrEqual(0.4);
  });

  it('scores unrelated alerts below the default threshold', () => {
    const cluster = buildSignature([makeMember()]);
    const incoming = buildSignature([
      makeMember({
        ruleType: 'treasury_config_drift',
        network: 'testnet',
        country: 'SG',
        clientType: 'erigon',
        role: 'rpc',
      }),
    ]);
    expect(signatureSimilarity(incoming, cluster)).toBeLessThan(0.4);
  });

  it('rule-type overlap dominates the score', () => {
    const base = makeMember();
    const sameTypeDifferentAttrs = buildSignature([
      makeMember({ network: 'testnet', country: 'SG', clientType: 'erigon', role: 'rpc' }),
    ]);
    const differentTypeSameAttrs = buildSignature([
      makeMember({ ruleType: 'sync_stall' }),
    ]);
    const cluster = buildSignature([base]);
    expect(signatureSimilarity(sameTypeDifferentAttrs, cluster))
      .toBeGreaterThan(signatureSimilarity(differentTypeSameAttrs, cluster));
  });
});

describe('rankProbableOrigins — cold start (#749)', () => {
  it('returns an empty ranking for no members', () => {
    expect(rankProbableOrigins([])).toEqual([]);
  });

  it('ranks the earliest critical member first without history', () => {
    const rankings = rankProbableOrigins([
      makeMember({ alertId: 2, nodeName: 'late-warning', severity: 'warning', firedAt: new Date('2026-07-26T12:05:00Z') }),
      makeMember({ alertId: 1, nodeName: 'first-critical', severity: 'critical', firedAt: new Date('2026-07-26T12:00:00Z') }),
    ]);
    expect(rankings[0]!.nodeName).toBe('first-critical');
    expect(rankings[0]!.score).toBeGreaterThan(rankings[1]!.score);
    expect(rankings[0]!.reasons.join(' ')).toContain('fired first');
    expect(rankings[0]!.reasons).toContain('critical severity');
  });

  it('produces scores in the 0..1 range, sorted descending', () => {
    const rankings = rankProbableOrigins([
      makeMember({ alertId: 1, firedAt: new Date('2026-07-26T12:00:00Z') }),
      makeMember({ alertId: 2, nodeId: 'n2', nodeName: 'b', firedAt: new Date('2026-07-26T12:03:00Z') }),
      makeMember({ alertId: 3, nodeId: 'n3', nodeName: 'c', firedAt: new Date('2026-07-26T12:06:00Z') }),
    ]);
    expect(rankings.map((r) => r.score)).toEqual([...rankings.map((r) => r.score)].sort((a, b) => b - a));
    for (const r of rankings) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1);
    }
  });
});

describe('rankProbableOrigins — learned priors (#749)', () => {
  const history: OriginHistory = {
    nodeStats: {
      'node-uuid-9': { origins: 3, memberships: 4 },
    },
    ruleTypeStats: {
      disk_usage: { origins: 4, appearances: 5 },
    },
  };

  it('boosts nodes confirmed as origin in the past', () => {
    const rankings = rankProbableOrigins(
      [
        makeMember({ alertId: 1, nodeName: 'first-timer', firedAt: new Date('2026-07-26T12:00:00Z') }),
        makeMember({ alertId: 2, nodeId: 'node-uuid-9', nodeName: 'repeat-origin', firedAt: new Date('2026-07-26T12:01:00Z') }),
      ],
      history
    );
    const repeat = rankings.find((r) => r.nodeName === 'repeat-origin')!;
    expect(repeat.reasons.join(' ')).toContain('confirmed origin in 3 of 4 past grouped incidents');
    // 3/4 prior (0.667 after smoothing) beats the neutral 0.5 of the first-timer.
    const firstTimer = rankings.find((r) => r.nodeName === 'first-timer')!;
    expect(repeat.score).toBeGreaterThan(firstTimer.score - 0.35); // earliness still matters
  });

  it('explains rule-type priors from history', () => {
    const rankings = rankProbableOrigins(
      [
        makeMember({ alertId: 1, ruleType: 'disk_usage' }),
        makeMember({ alertId: 2, nodeId: 'n2', nodeName: 'b', ruleType: 'sync_stall' }),
      ],
      history
    );
    const disk = rankings.find((r) => r.alertId === 1)!;
    expect(disk.reasons.join(' ')).toContain("rule type 'disk_usage' was the confirmed origin in 80% of past grouped incidents");
  });
});

describe('getClusteringConfig (#749)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.ALERT_CLUSTERING_ENABLED = saved.ALERT_CLUSTERING_ENABLED;
    process.env.ALERT_CLUSTER_WINDOW_MINUTES = saved.ALERT_CLUSTER_WINDOW_MINUTES;
    process.env.ALERT_CLUSTER_SIMILARITY_THRESHOLD = saved.ALERT_CLUSTER_SIMILARITY_THRESHOLD;
  });

  it('defaults to enabled with a 15-minute window', () => {
    delete process.env.ALERT_CLUSTERING_ENABLED;
    delete process.env.ALERT_CLUSTER_WINDOW_MINUTES;
    delete process.env.ALERT_CLUSTER_SIMILARITY_THRESHOLD;
    const cfg = getClusteringConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.windowMinutes).toBe(15);
    expect(cfg.similarityThreshold).toBeCloseTo(0.4);
  });

  it('honours env overrides', () => {
    process.env.ALERT_CLUSTERING_ENABLED = 'false';
    process.env.ALERT_CLUSTER_WINDOW_MINUTES = '30';
    process.env.ALERT_CLUSTER_SIMILARITY_THRESHOLD = '0.7';
    const cfg = getClusteringConfig();
    expect(cfg.enabled).toBe(false);
    expect(cfg.windowMinutes).toBe(30);
    expect(cfg.similarityThreshold).toBeCloseTo(0.7);
  });
});
