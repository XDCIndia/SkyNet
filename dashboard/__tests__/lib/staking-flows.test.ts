import { describe, it, expect, afterEach } from 'vitest';
import {
  DEFAULT_CHURN_ALERT_THRESHOLD,
  DEFAULT_WINDOW_HOURS,
  MAX_WINDOW_HOURS,
  STAKING_CONTRACT_ADDRESS,
  assessMasternodeChurn,
  buildStakingFlowReport,
  getChurnAlertThreshold,
  getStakingFlowWindowHours,
  type StakingFlowEvent,
} from '@/lib/staking-flows';

const NOW = new Date('2026-07-27T12:00:00.000Z');
const XDC = (n: number) => (BigInt(n) * 10n ** 18n).toString();

function ev(partial: Partial<StakingFlowEvent>): StakingFlowEvent {
  return {
    eventName: 'Vote',
    candidate: null,
    actor: null,
    capWei: null,
    blockNumber: 100,
    ...partial,
  };
}

describe('staking-flows env config (#675)', () => {
  afterEach(() => {
    delete process.env.STAKING_FLOW_WINDOW_HOURS;
    delete process.env.STAKING_CHURN_ALERT_THRESHOLD;
  });

  it('defaults the window to 24h and the churn threshold to 5', () => {
    expect(getStakingFlowWindowHours()).toBe(DEFAULT_WINDOW_HOURS);
    expect(getChurnAlertThreshold()).toBe(DEFAULT_CHURN_ALERT_THRESHOLD);
  });

  it('honours valid env overrides and rejects invalid ones', () => {
    process.env.STAKING_FLOW_WINDOW_HOURS = '72';
    expect(getStakingFlowWindowHours()).toBe(72);
    process.env.STAKING_FLOW_WINDOW_HOURS = '0';
    expect(getStakingFlowWindowHours()).toBe(DEFAULT_WINDOW_HOURS);
    process.env.STAKING_FLOW_WINDOW_HOURS = String(MAX_WINDOW_HOURS + 1);
    expect(getStakingFlowWindowHours()).toBe(DEFAULT_WINDOW_HOURS);
    process.env.STAKING_FLOW_WINDOW_HOURS = 'abc';
    expect(getStakingFlowWindowHours()).toBe(DEFAULT_WINDOW_HOURS);

    process.env.STAKING_CHURN_ALERT_THRESHOLD = '10';
    expect(getChurnAlertThreshold()).toBe(10);
    process.env.STAKING_CHURN_ALERT_THRESHOLD = '-3';
    expect(getChurnAlertThreshold()).toBe(DEFAULT_CHURN_ALERT_THRESHOLD);
    process.env.STAKING_CHURN_ALERT_THRESHOLD = 'nope';
    expect(getChurnAlertThreshold()).toBe(DEFAULT_CHURN_ALERT_THRESHOLD);
  });
});

describe('buildStakingFlowReport (#675)', () => {
  it('returns an empty report when there are no events', () => {
    const report = buildStakingFlowReport([], { now: NOW, windowHours: 24 });

    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.until).toBe(NOW.toISOString());
    expect(report.since).toBe('2026-07-26T12:00:00.000Z');
    expect(report.stakingContract).toBe(STAKING_CONTRACT_ADDRESS);
    expect(report.eventCount).toBe(0);
    expect(report.stakeInflowXdc).toBe(0);
    expect(report.stakeOutflowXdc).toBe(0);
    expect(report.netStakeFlowXdc).toBe(0);
    expect(report.distinctActors).toBe(0);
    expect(report.distinctCandidates).toBe(0);
    expect(report.churn).toEqual({ joins: 0, exits: 0, churnEvents: 0, churnRatePerDay: 0 });
  });

  it('aggregates flows, actors, candidates and churn', () => {
    const report = buildStakingFlowReport(
      [
        ev({ eventName: 'Propose', candidate: '0xCandidateA', actor: '0xOwnerA', capWei: XDC(10_000_000) }),
        ev({ eventName: 'Vote', candidate: '0xCandidateA', actor: '0xVoter1', capWei: XDC(50_000) }),
        ev({ eventName: 'Vote', candidate: '0xCandidateB', actor: '0xVoter2', capWei: XDC(25_000) }),
        ev({ eventName: 'Unvote', candidate: '0xCandidateB', actor: '0xVoter2', capWei: XDC(10_000) }),
        ev({ eventName: 'Resign', candidate: '0xCandidateC', actor: '0xOwnerC' }),
        ev({ eventName: 'Transfer', candidate: '0xIgnored', actor: '0xIgnored' }), // unknown name ignored
      ],
      { now: NOW, windowHours: 24 }
    );

    expect(report.eventCount).toBe(5);
    expect(report.proposeCount).toBe(1);
    expect(report.voteCount).toBe(2);
    expect(report.unvoteCount).toBe(1);
    expect(report.resignCount).toBe(1);
    expect(report.stakeInflowXdc).toBe(10_075_000);
    expect(report.stakeOutflowXdc).toBe(10_000);
    expect(report.netStakeFlowXdc).toBe(10_065_000);
    expect(report.distinctActors).toBe(4);
    expect(report.distinctCandidates).toBe(3);
    expect(report.churn).toEqual({ joins: 1, exits: 1, churnEvents: 2, churnRatePerDay: 2 });
  });

  it('normalizes xdc-prefixed and mixed-case addresses before counting', () => {
    const report = buildStakingFlowReport(
      [
        ev({ eventName: 'Vote', candidate: '0xABC', actor: 'xdcDEF' }),
        ev({ eventName: 'Vote', candidate: '0xabc', actor: '0xdef' }),
      ],
      { now: NOW, windowHours: 24 }
    );

    expect(report.distinctCandidates).toBe(1);
    expect(report.distinctActors).toBe(1);
  });

  it('dedupes repeated joins/exits of the same candidate', () => {
    const report = buildStakingFlowReport(
      [
        ev({ eventName: 'Resign', candidate: '0xCandidateC' }),
        ev({ eventName: 'Resign', candidate: '0xCandidateC' }),
      ],
      { now: NOW, windowHours: 24 }
    );

    expect(report.resignCount).toBe(2);
    expect(report.churn.exits).toBe(1);
    expect(report.churn.churnEvents).toBe(1);
  });

  it('falls back to raw event counts when events are undecoded', () => {
    const report = buildStakingFlowReport(
      [
        ev({ eventName: 'Propose' }),
        ev({ eventName: 'Resign' }),
        ev({ eventName: 'Resign' }),
      ],
      { now: NOW, windowHours: 12 }
    );

    expect(report.churn).toEqual({ joins: 1, exits: 2, churnEvents: 3, churnRatePerDay: 6 });
  });

  it('treats missing or malformed caps as zero flow', () => {
    const report = buildStakingFlowReport(
      [
        ev({ eventName: 'Vote', capWei: 'not-a-number' }),
        ev({ eventName: 'Vote', capWei: '-5' }),
        ev({ eventName: 'Vote', capWei: XDC(100) }),
      ],
      { now: NOW, windowHours: 24 }
    );

    expect(report.stakeInflowXdc).toBe(100);
  });

  it('normalizes churn rate to a 24h rate for non-24h windows', () => {
    const report = buildStakingFlowReport(
      [ev({ eventName: 'Propose', candidate: '0xA' })],
      { now: NOW, windowHours: 12 }
    );

    expect(report.churn.churnEvents).toBe(1);
    expect(report.churn.churnRatePerDay).toBe(2);
  });
});

describe('assessMasternodeChurn (#675)', () => {
  function reportWithChurn(joins: number, exits: number) {
    const events: StakingFlowEvent[] = [
      ...Array.from({ length: joins }, (_, i) =>
        ev({ eventName: 'Propose', candidate: `0xjoin${i}` })
      ),
      ...Array.from({ length: exits }, (_, i) =>
        ev({ eventName: 'Resign', candidate: `0xexit${i}` })
      ),
    ];
    return buildStakingFlowReport(events, { now: NOW, windowHours: 24 });
  }

  it('does not alert below the threshold', () => {
    const assessment = assessMasternodeChurn(reportWithChurn(2, 2), { threshold: 5 });

    expect(assessment.exceeded).toBe(false);
    expect(assessment.severity).toBe('none');
    expect(assessment.alerts).toEqual([]);
    expect(assessment.churnEvents).toBe(4);
  });

  it('raises a warning alert at the threshold', () => {
    const assessment = assessMasternodeChurn(reportWithChurn(3, 2), { threshold: 5 });

    expect(assessment.exceeded).toBe(true);
    expect(assessment.severity).toBe('warning');
    expect(assessment.alerts).toHaveLength(1);
    const alert = assessment.alerts[0]!;
    expect(alert.kind).toBe('masternode_churn');
    expect(alert.severity).toBe('warning');
    expect(alert.message).toContain('3 masternode join(s)');
    expect(alert.message).toContain('2 exit(s)');
    // Fingerprint dedupes to one alert per UTC hour bucket.
    expect(alert.fingerprint).toBe('masternode-churn:2026-07-27T12');
  });

  it('escalates to critical at twice the threshold', () => {
    const assessment = assessMasternodeChurn(reportWithChurn(6, 4), { threshold: 5 });

    expect(assessment.exceeded).toBe(true);
    expect(assessment.severity).toBe('critical');
    expect(assessment.alerts[0]!.severity).toBe('critical');
  });

  it('uses the default threshold when none is given', () => {
    const assessment = assessMasternodeChurn(reportWithChurn(3, 2));

    expect(assessment.threshold).toBe(DEFAULT_CHURN_ALERT_THRESHOLD);
    expect(assessment.exceeded).toBe(true);
  });
});
