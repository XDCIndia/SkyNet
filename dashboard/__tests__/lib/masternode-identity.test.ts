import { describe, it, expect } from 'vitest';
import {
  computeStakeBreakdown,
  parseXdcAmount,
  validateIdentityInput,
  withStakeDeltas,
  MAX_MONIKER_LENGTH,
  MAX_URL_LENGTH,
  MAX_CONTACT_LENGTH,
} from '@/lib/masternode-identity';

const OWNER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VOTER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const VOTER_C = '0xcccccccccccccccccccccccccccccccccccccccc';

describe('validateIdentityInput (#698)', () => {
  it('accepts a minimal moniker-only registration', () => {
    const result = validateIdentityInput({ moniker: 'My Node' });
    expect(result.valid).toBe(true);
    expect(result.value).toEqual({
      moniker: 'My Node',
      avatarUrl: null,
      website: null,
      contact: null,
    });
  });

  it('requires a non-empty moniker', () => {
    expect(validateIdentityInput({}).valid).toBe(false);
    expect(validateIdentityInput({ moniker: '   ' }).valid).toBe(false);
    expect(validateIdentityInput({ moniker: 42 }).valid).toBe(false);
  });

  it('trims whitespace from moniker', () => {
    const result = validateIdentityInput({ moniker: '  Padded  ' });
    expect(result.valid).toBe(true);
    expect(result.value?.moniker).toBe('Padded');
  });

  it('rejects over-long fields', () => {
    expect(
      validateIdentityInput({ moniker: 'x'.repeat(MAX_MONIKER_LENGTH + 1) }).valid,
    ).toBe(false);
    expect(
      validateIdentityInput({
        moniker: 'ok',
        website: `https://example.com/${'x'.repeat(MAX_URL_LENGTH)}`,
      }).valid,
    ).toBe(false);
    expect(
      validateIdentityInput({ moniker: 'ok', contact: 'x'.repeat(MAX_CONTACT_LENGTH + 1) }).valid,
    ).toBe(false);
  });

  it('accepts http(s) URLs and rejects other schemes or garbage', () => {
    expect(
      validateIdentityInput({ moniker: 'ok', website: 'https://node.example.com' }).valid,
    ).toBe(true);
    expect(
      validateIdentityInput({ moniker: 'ok', avatarUrl: 'http://cdn.example.com/a.png' }).valid,
    ).toBe(true);
    expect(validateIdentityInput({ moniker: 'ok', website: 'ftp://x' }).valid).toBe(false);
    expect(validateIdentityInput({ moniker: 'ok', website: 'not a url' }).valid).toBe(false);
    // javascript: URLs must never be stored for rendering
    expect(
      validateIdentityInput({ moniker: 'ok', avatarUrl: 'javascript:alert(1)' }).valid,
    ).toBe(false);
  });

  it('treats empty strings as field clears (null)', () => {
    const result = validateIdentityInput({ moniker: 'ok', website: '', contact: '  ' });
    expect(result.valid).toBe(true);
    expect(result.value?.website).toBeNull();
    expect(result.value?.contact).toBeNull();
  });

  it('rejects non-string field types', () => {
    expect(validateIdentityInput({ moniker: 'ok', website: 5 }).valid).toBe(false);
    expect(validateIdentityInput({ moniker: 'ok', contact: {} }).valid).toBe(false);
  });

  it('rejects non-object bodies', () => {
    expect(validateIdentityInput(null as any).valid).toBe(false);
    expect(validateIdentityInput('x' as any).valid).toBe(false);
  });
});

describe('parseXdcAmount (#698)', () => {
  it('parses formatted amounts with commas', () => {
    expect(parseXdcAmount('10,000,000.00')).toBe(10_000_000);
    expect(parseXdcAmount('1,234.50')).toBe(1234.5);
  });

  it('returns 0 for missing or unparseable input', () => {
    expect(parseXdcAmount(undefined)).toBe(0);
    expect(parseXdcAmount(null)).toBe(0);
    expect(parseXdcAmount('')).toBe(0);
    expect(parseXdcAmount('abc')).toBe(0);
  });
});

describe('computeStakeBreakdown (#698)', () => {
  it('splits self vs delegated when the owner is in the voter set', () => {
    const breakdown = computeStakeBreakdown('20,000,000.00', OWNER, [
      { address: OWNER, stake: '10,000,000.00' },
      { address: VOTER_B, stake: '6,000,000.00' },
      { address: VOTER_C, stake: '4,000,000.00' },
    ]);
    expect(breakdown.selfStake).toBe(10_000_000);
    expect(breakdown.delegatedStake).toBe(10_000_000);
    expect(breakdown.selfIsVoter).toBe(true);
    expect(breakdown.voterCount).toBe(3);
    expect(breakdown.delegatedVoterCount).toBe(2);
    expect(breakdown.selfStakePercent).toBeCloseTo(50);
    expect(breakdown.delegatedStakePercent).toBeCloseTo(50);
  });

  it('matches the owner case-insensitively across 0x/xdc forms', () => {
    const breakdown = computeStakeBreakdown('10,000,000.00', OWNER.toUpperCase().replace('0X', '0x'), [
      { address: 'xdc' + OWNER.slice(2), stake: '10,000,000.00' },
    ]);
    expect(breakdown.selfIsVoter).toBe(true);
    expect(breakdown.selfStake).toBe(10_000_000);
  });

  it('falls back to the residual when the owner is not in the voter set', () => {
    const breakdown = computeStakeBreakdown('15,000,000.00', OWNER, [
      { address: VOTER_B, stake: '4,000,000.00' },
      { address: VOTER_C, stake: '1,000,000.00' },
    ]);
    expect(breakdown.selfIsVoter).toBe(false);
    expect(breakdown.selfStake).toBe(10_000_000);
    expect(breakdown.delegatedStake).toBe(5_000_000);
  });

  it('clamps the residual at zero when voter stakes exceed the total', () => {
    const breakdown = computeStakeBreakdown('1,000.00', OWNER, [
      { address: VOTER_B, stake: '2,000.00' },
    ]);
    expect(breakdown.selfStake).toBe(0);
  });

  it('handles no owner and no voters', () => {
    const breakdown = computeStakeBreakdown('10,000,000.00', undefined, []);
    expect(breakdown.selfStake).toBe(10_000_000);
    expect(breakdown.delegatedStake).toBe(0);
    expect(breakdown.selfStakePercent).toBe(100);
    expect(breakdown.delegatedStakePercent).toBe(0);
  });

  it('returns zeroed percentages for zero total stake', () => {
    const breakdown = computeStakeBreakdown('0', OWNER, []);
    expect(breakdown.selfStakePercent).toBe(0);
    expect(breakdown.delegatedStakePercent).toBe(0);
  });
});

describe('withStakeDeltas (#698)', () => {
  it('computes per-epoch change for a newest-first list', () => {
    const history = withStakeDeltas([
      { epoch: 3, totalStakeXdc: '12000.00', selfStakeXdc: '10000.00', delegatedStakeXdc: '2000.00', voterCount: 2 },
      { epoch: 2, totalStakeXdc: '11000.00', selfStakeXdc: '10000.00', delegatedStakeXdc: '1000.00', voterCount: 1 },
      { epoch: 1, totalStakeXdc: '10000.00', selfStakeXdc: '10000.00', delegatedStakeXdc: '0.00', voterCount: 0 },
    ]);
    expect(history[0]?.changeXdc).toBe(1000);
    expect(history[1]?.changeXdc).toBe(1000);
    expect(history[2]?.changeXdc).toBeNull();
  });

  it('reports negative changes', () => {
    const history = withStakeDeltas([
      { epoch: 2, totalStakeXdc: '9000.00', selfStakeXdc: '9000.00', delegatedStakeXdc: '0.00', voterCount: 0 },
      { epoch: 1, totalStakeXdc: '10000.00', selfStakeXdc: '10000.00', delegatedStakeXdc: '0.00', voterCount: 0 },
    ]);
    expect(history[0]?.changeXdc).toBe(-1000);
  });

  it('handles an empty history', () => {
    expect(withStakeDeltas([])).toEqual([]);
  });
});
