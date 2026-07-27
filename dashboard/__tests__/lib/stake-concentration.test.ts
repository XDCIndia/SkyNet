import { describe, it, expect } from 'vitest';
import {
  buildStakeConcentrationReport,
  normalizeStakeAddress,
  type EntityMasternodeStake,
} from '@/lib/stake-concentration';

const NOW = new Date('2026-07-27T00:00:00.000Z');

function mn(address: string, stakeXdc: number, owner: string | null = null): EntityMasternodeStake {
  return { address, owner, stakeXdc };
}

describe('normalizeStakeAddress (#677)', () => {
  it('normalizes case and xdc prefix', () => {
    expect(normalizeStakeAddress('XDCa43a99c9752166ec30c8369ce1e84de43be1e617')).toBe(
      '0xa43a99c9752166ec30c8369ce1e84de43be1e617'
    );
    expect(normalizeStakeAddress(' 0xABC ')).toBe('0xabc');
  });

  it('returns empty string for empty input', () => {
    expect(normalizeStakeAddress(null)).toBe('');
    expect(normalizeStakeAddress(undefined)).toBe('');
    expect(normalizeStakeAddress('   ')).toBe('');
  });
});

describe('buildStakeConcentrationReport (#677)', () => {
  it('returns an empty report when no usable stake exists', () => {
    const report = buildStakeConcentrationReport(
      [mn('0x1', 0), mn('0x2', -5), mn('0x3', NaN)],
      { now: NOW }
    );
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.masternodeCount).toBe(0);
    expect(report.totalStakeXdc).toBe(0);
    expect(report.entityCount).toBe(0);
    expect(report.hhi).toBe(0);
    expect(report.level).toBe('low');
    expect(report.nakamotoCoefficient).toBe(0);
    expect(report.supermajorityCoefficient).toBe(0);
    expect(report.gini).toBe(0);
    expect(report.topEntity).toBeNull();
    expect(report.entities).toEqual([]);
  });

  it('groups masternodes by owner and weights concentration by combined stake', () => {
    // Entity A runs 3 masternodes (60 XDC total), B and C one each.
    const report = buildStakeConcentrationReport(
      [
        mn('0xa1', 30, '0xownerA'),
        mn('0xa2', 20, '0xownerA'),
        mn('0xa3', 10, '0xownerA'),
        mn('0xb1', 25, '0xownerB'),
        mn('0xc1', 15, '0xownerC'),
      ],
      { now: NOW }
    );

    expect(report.masternodeCount).toBe(5);
    expect(report.totalStakeXdc).toBe(100);
    expect(report.entityCount).toBe(3);
    expect(report.multiMasternodeEntities).toBe(1);

    const a = report.entities[0]!;
    expect(a.key).toBe('0xownera');
    expect(a.ownerKnown).toBe(true);
    expect(a.masternodeCount).toBe(3);
    expect(a.stakeXdc).toBe(60);
    expect(a.share).toBe(0.6);

    // HHI = 0.6² + 0.25² + 0.15² = 0.445 → high
    expect(report.hhi).toBeCloseTo(0.445, 3);
    expect(report.level).toBe('high');
    // >1/3 of stake: entity A alone (0.6) → 1. >2/3: A + B → 2.
    expect(report.nakamotoCoefficient).toBe(1);
    expect(report.supermajorityCoefficient).toBe(2);
    expect(report.topEntity?.key).toBe('0xownera');
  });

  it('treats masternodes without an owner as singleton entities', () => {
    const report = buildStakeConcentrationReport(
      [mn('0xa', 50), mn('0xb', 50, ''), mn('0xc', 50, '0x0000000000000000000000000000000000000000')],
      { now: NOW }
    );
    expect(report.entityCount).toBe(3);
    expect(report.entities.every(e => !e.ownerKnown)).toBe(true);
    // Equal thirds: HHI = 3 * (1/3)² ≈ 0.333 → high, Nakamoto = 2.
    expect(report.hhi).toBeCloseTo(0.333, 3);
    expect(report.nakamotoCoefficient).toBe(2);
    expect(report.gini).toBe(0);
  });

  it('normalizes xdc-prefixed and mixed-case owners into one entity', () => {
    const report = buildStakeConcentrationReport(
      [mn('0xa1', 10, 'XDCownerA'), mn('0xa2', 10, '0xOWNERA')],
      { now: NOW }
    );
    expect(report.entityCount).toBe(1);
    expect(report.entities[0]!.masternodeCount).toBe(2);
  });

  it('classifies moderate and low concentration bands', () => {
    // 5 equal entities: HHI = 0.2 → moderate.
    const moderate = buildStakeConcentrationReport(
      ['0xa', '0xb', '0xc', '0xd', '0xe'].map(a => mn(a, 100)),
      { now: NOW }
    );
    expect(moderate.hhi).toBeCloseTo(0.2, 3);
    expect(moderate.level).toBe('moderate');

    // 10 equal entities: HHI = 0.1 → low.
    const low = buildStakeConcentrationReport(
      Array.from({ length: 10 }, (_, i) => mn(`0x${i}`, 100)),
      { now: NOW }
    );
    expect(low.level).toBe('low');
  });

  it('resolves display names from the names map (owner key first, then members)', () => {
    const names = new Map([
      ['0xownera', 'Alpha Staking'],
      ['0xb1', 'Beta Node'],
    ]);
    const report = buildStakeConcentrationReport(
      [mn('0xa1', 60, '0xownerA'), mn('0xb1', 40)],
      { names, now: NOW }
    );
    expect(report.entities[0]!.name).toBe('Alpha Staking');
    expect(report.entities[1]!.name).toBe('Beta Node');
    expect(report.topEntity?.name).toBe('Alpha Staking');
  });

  it('sorts entities by stake descending with deterministic tie-breaks', () => {
    const report = buildStakeConcentrationReport(
      [mn('0xb', 100), mn('0xa', 100), mn('0xc', 50)],
      { now: NOW }
    );
    expect(report.entities.map(e => e.key)).toEqual(['0xa', '0xb', '0xc']);
  });
});
