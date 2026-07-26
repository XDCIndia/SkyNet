import { describe, it, expect } from 'vitest';
import {
  EPOCH_LENGTH,
  parseClientVersion,
  compareVersions,
  isVersionAtLeast,
  epochForBlock,
  recentEpochBoundaries,
  diffValidatorSets,
  computeAdoption,
  computeCountdown,
} from '@/lib/upgrades';

// Fixtures shaped like real skynet.node_metrics.client_version reports.
const XDC_LATEST = 'XDC/v2.6.8-stable/linux-amd64/go1.21.5';
const XDC_OLD = 'XDC/v2.4.0/linux-amd64/go1.20.1';
const GETH_STYLE = 'Geth/v1.10.26-stable/linux-amd64/go1.18.5';

describe('parseClientVersion', () => {
  it('parses XDC client strings', () => {
    expect(parseClientVersion(XDC_LATEST)).toEqual({
      client: 'XDC', version: '2.6.8', major: 2, minor: 6, patch: 8,
    });
  });

  it('parses bare semver with leading v', () => {
    expect(parseClientVersion('v2.4.0')).toMatchObject({ client: '', version: '2.4.0' });
  });

  it('parses two-part versions as patch 0', () => {
    expect(parseClientVersion('XDC/v2.5/linux')).toMatchObject({ version: '2.5.0', patch: 0 });
  });

  it('returns null for hostile/garbage input', () => {
    expect(parseClientVersion('')).toBeNull();
    expect(parseClientVersion(null)).toBeNull();
    expect(parseClientVersion(undefined)).toBeNull();
    expect(parseClientVersion(42)).toBeNull();
    expect(parseClientVersion('not-a-version')).toBeNull();
    expect(parseClientVersion('<script>alert(1)</script>')).toBeNull();
    expect(parseClientVersion('x'.repeat(500))).toBeNull();
  });
});

describe('compareVersions / isVersionAtLeast', () => {
  it('orders semver-ish versions correctly', () => {
    expect(compareVersions('v2.6.8', 'v2.6.8')).toBe(0);
    expect(compareVersions('v2.6.8', 'v2.6.7')).toBe(1);
    expect(compareVersions('v2.6.8', 'v2.10.0')).toBe(-1);
    expect(compareVersions('2.6', '2.6.0')).toBe(0);
    expect(compareVersions(XDC_OLD, XDC_LATEST)).toBe(-1);
  });

  it('returns null when either side is unparseable', () => {
    expect(compareVersions('garbage', 'v2.6.8')).toBeNull();
    expect(compareVersions('v2.6.8', '')).toBeNull();
  });

  it('isVersionAtLeast fails closed on unparseable input', () => {
    expect(isVersionAtLeast('v2.6.8', 'v2.6.8')).toBe(true);
    expect(isVersionAtLeast(XDC_LATEST, 'v2.6.0')).toBe(true);
    expect(isVersionAtLeast(XDC_OLD, 'v2.6.8')).toBe(false);
    expect(isVersionAtLeast('garbage', 'v2.6.8')).toBe(false);
    expect(isVersionAtLeast(null, 'v2.6.8')).toBe(false);
  });
});

describe('epoch math', () => {
  it('maps blocks to epochs (900-block epochs)', () => {
    expect(EPOCH_LENGTH).toBe(900);
    expect(epochForBlock(0)).toBe(0);
    expect(epochForBlock(899)).toBe(0);
    expect(epochForBlock(900)).toBe(1);
    expect(epochForBlock(90045)).toBe(100);
  });

  it('lists recent epoch boundaries newest-first with current flagged', () => {
    const boundaries = recentEpochBoundaries(90045, 3);
    expect(boundaries).toHaveLength(3);
    expect(boundaries[0]).toEqual({
      epoch: 100, startBlock: 90000, endBlock: 90899, isCurrent: true,
    });
    expect(boundaries[1]?.epoch).toBe(99);
    expect(boundaries[2]?.epoch).toBe(98);
    expect(boundaries[1]?.isCurrent).toBe(false);
  });
});

describe('diffValidatorSets', () => {
  const prev = ['xdcAAA', 'xdcBBB', 'xdcCCC'];
  const curr = ['xdcBBB', 'xdcCCC', 'xdcDDD'];

  it('detects added and removed validators', () => {
    const diff = diffValidatorSets(101, prev, curr);
    expect(diff.epoch).toBe(101);
    expect(diff.added).toEqual(['xdcDDD']);
    expect(diff.removed).toEqual(['xdcAAA']);
    expect(diff.retained).toBe(2);
    expect(diff.previousCount).toBe(3);
    expect(diff.count).toBe(3);
    expect(diff.changed).toBe(true);
  });

  it('reports no change for identical sets', () => {
    const diff = diffValidatorSets(101, prev, prev);
    expect(diff.changed).toBe(false);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  it('compares addresses case-insensitively', () => {
    const diff = diffValidatorSets(101, ['xdcAAA'], ['XDCaaa']);
    expect(diff.changed).toBe(false);
  });
});

describe('computeAdoption', () => {
  const nodes = [
    { node_id: 'n1', client_version: XDC_LATEST },
    { node_id: 'n2', client_version: XDC_OLD },
    { node_id: 'n3', client_version: GETH_STYLE },
    { node_id: 'n4', client_version: 'garbage-string' },
  ];

  it('computes adoption against per-client minimums', () => {
    const report = computeAdoption(nodes, { XDC: 'v2.6.8' });
    expect(report.totalNodes).toBe(4);
    expect(report.readyNodes).toBe(1); // only n1
    expect(report.adoptionPercent).toBe(25);
    expect(report.staleNodes.map((s) => s.nodeId)).toContain('n2');
  });

  it('matches client names case-insensitively', () => {
    const report = computeAdoption(nodes, { xdc: 'v2.6.8' });
    expect(report.perClient[0]?.client).toBe('xdc');
    expect(report.perClient[0]?.total).toBe(2); // n1 + n2
    expect(report.perClient[0]?.ready).toBe(1);
  });

  it('ignores unparseable minimum versions', () => {
    const report = computeAdoption(nodes, { XDC: 'not-a-version' });
    expect(report.readyNodes).toBe(0);
    expect(report.perClient).toHaveLength(0);
  });

  it('handles an empty fleet', () => {
    const report = computeAdoption([], { XDC: 'v2.6.8' });
    expect(report.totalNodes).toBe(0);
    expect(report.adoptionPercent).toBe(0);
  });
});

describe('computeCountdown', () => {
  it('computes blocks/seconds remaining and ETA', () => {
    const now = 1_700_000_000_000;
    const cd = computeCountdown(90900, 90045, 2, now);
    expect(cd.blocksRemaining).toBe(855);
    expect(cd.secondsRemaining).toBe(1710);
    expect(cd.reached).toBe(false);
    expect(cd.estimatedTime).toBe(new Date(now + 1710 * 1000).toISOString());
  });

  it('clamps at zero once the target is reached', () => {
    const cd = computeCountdown(90000, 90100, 2);
    expect(cd.blocksRemaining).toBe(0);
    expect(cd.secondsRemaining).toBe(0);
    expect(cd.reached).toBe(true);
  });
});
