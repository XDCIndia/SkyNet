import { describe, it, expect } from 'vitest';
import {
  buildRewardsCsv,
  checkpointBlockForEpoch,
  computeRewardTotals,
  csvEscapeField,
  EPOCH_LENGTH,
  normalizeAddress,
  parseEpochRewardForAddress,
  rewardRowToCsvLine,
  rewardWeiToUsd,
  sumRewardWei,
  weiToXdcString,
  EpochReward,
} from '@/lib/reward-ledger';

const MN_A = '0x1111111111111111111111111111111111111111';
const MN_B = '0x2222222222222222222222222222222222222222';

function makeRow(overrides: Partial<EpochReward> = {}): EpochReward {
  return {
    address: MN_A,
    epoch: 12000,
    checkpointBlock: 12000 * EPOCH_LENGTH,
    rewardWei: '83000000000000000000', // 83 XDC
    source: 'chain',
    recordedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('reward-ledger: address + epoch helpers', () => {
  it('normalizes xdc-prefixed and mixed-case addresses', () => {
    expect(normalizeAddress('xdc' + MN_A.slice(2))).toBe(MN_A);
    expect(normalizeAddress(MN_A.toUpperCase().replace('0X', '0x'))).toBe(MN_A);
  });

  it('computes the checkpoint block for an epoch (900-block epochs)', () => {
    expect(EPOCH_LENGTH).toBe(900);
    expect(checkpointBlockForEpoch(12000)).toBe(10800000);
    expect(checkpointBlockForEpoch(0)).toBe(0);
  });
});

describe('reward-ledger: wei math (bigint-exact)', () => {
  it('converts wei to XDC without float precision loss', () => {
    expect(weiToXdcString('83000000000000000000')).toBe('83');
    expect(weiToXdcString('83123456789012345678')).toBe('83.1234');
    expect(weiToXdcString('1')).toBe('0');
    expect(weiToXdcString('100000000000000')).toBe('0.0001');
    expect(weiToXdcString('0')).toBe('0');
  });

  it('truncates beyond 4 decimals instead of rounding', () => {
    expect(weiToXdcString('99999999999999')).toBe('0'); // 0.0000999... < 0.0001
    expect(weiToXdcString('199999999999999')).toBe('0.0001'); // truncated, not 0.0002
    expect(weiToXdcString('123456789012345678901234')).toBe('123456.789');
  });

  it('sums wei amounts larger than Number.MAX_SAFE_INTEGER', () => {
    const big = '9007199254740993000000000000000000'; // >> MAX_SAFE_INTEGER
    expect(sumRewardWei([big, big])).toBe(
      (BigInt(big) * 2n).toString(),
    );
    expect(sumRewardWei([])).toBe('0');
  });

  it('computes USD values and degrades to null without a price', () => {
    expect(rewardWeiToUsd('83000000000000000000', 0.05)).toBe('4.15');
    expect(rewardWeiToUsd('83000000000000000000', null)).toBeNull();
    expect(rewardWeiToUsd('83000000000000000000', 0)).toBeNull();
    expect(rewardWeiToUsd('83000000000000000000', -1)).toBeNull();
    expect(rewardWeiToUsd('83000000000000000000', NaN)).toBeNull();
    expect(rewardWeiToUsd('not-a-number', 0.05)).toBeNull();
  });
});

describe('reward-ledger: computeRewardTotals', () => {
  it('aggregates totals across epochs', () => {
    const totals = computeRewardTotals([
      makeRow({ epoch: 11998, rewardWei: '83000000000000000000' }),
      makeRow({ epoch: 11999, rewardWei: '0' }),
      makeRow({ epoch: 12000, rewardWei: '17000000000000000000' }),
    ], 0.1);

    expect(totals.totalRewardWei).toBe('100000000000000000000');
    expect(totals.totalRewardXdc).toBe('100');
    expect(totals.totalRewardUsd).toBe('10.00');
    expect(totals.epochCount).toBe(3);
    expect(totals.firstEpoch).toBe(11998);
    expect(totals.lastEpoch).toBe(12000);
  });

  it('handles an empty ledger', () => {
    const totals = computeRewardTotals([]);
    expect(totals.totalRewardWei).toBe('0');
    expect(totals.totalRewardXdc).toBe('0');
    expect(totals.totalRewardUsd).toBeNull();
    expect(totals.epochCount).toBe(0);
    expect(totals.firstEpoch).toBeNull();
    expect(totals.lastEpoch).toBeNull();
  });
});

describe('reward-ledger: parseEpochRewardForAddress', () => {
  it('parses the { rewards: { addr: hex } } shape', () => {
    const result = { rewards: { [MN_A]: '0x480c9d4a8000000' } }; // 0.08 XDC
    expect(parseEpochRewardForAddress(result, MN_A)).toBe(
      BigInt('0x480c9d4a8000000').toString(),
    );
  });

  it('parses the { rewards: { addr: { reward } } } shape', () => {
    const result = { rewards: { [MN_B]: { reward: '83000000000000000000', signers: {} } } };
    expect(parseEpochRewardForAddress(result, MN_B)).toBe('83000000000000000000');
  });

  it('parses a bare address->reward map', () => {
    expect(parseEpochRewardForAddress({ [MN_A]: '1000' }, MN_A)).toBe('1000');
  });

  it('matches addresses case-insensitively and with xdc prefix', () => {
    const result = { rewards: { ['0X' + MN_A.slice(2).toUpperCase()]: '5000' } };
    expect(parseEpochRewardForAddress(result, 'xdc' + MN_A.slice(2))).toBe('5000');
  });

  it('returns null when the address has no reward entry (e.g. penalized)', () => {
    const result = { rewards: { [MN_B]: '1000' } };
    expect(parseEpochRewardForAddress(result, MN_A)).toBeNull();
  });

  it('returns null for malformed results (hostile chain input)', () => {
    expect(parseEpochRewardForAddress(null, MN_A)).toBeNull();
    expect(parseEpochRewardForAddress('garbage', MN_A)).toBeNull();
    expect(parseEpochRewardForAddress({ rewards: { [MN_A]: '0xZZZ' } }, MN_A)).toBeNull();
    expect(parseEpochRewardForAddress({ rewards: { [MN_A]: { noReward: 1 } } }, MN_A)).toBeNull();
  });
});

describe('reward-ledger: CSV export format', () => {
  it('escapes fields per RFC 4180', () => {
    expect(csvEscapeField('plain')).toBe('plain');
    expect(csvEscapeField('has,comma')).toBe('"has,comma"');
    expect(csvEscapeField('has"quote')).toBe('"has""quote"');
    expect(csvEscapeField('has\nnewline')).toBe('"has\nnewline"');
    expect(csvEscapeField('has\rcr')).toBe('"has\rcr"');
  });

  it('serializes a row with all 8 columns', () => {
    const line = rewardRowToCsvLine(makeRow(), '4.15');
    expect(line).toBe(
      `${MN_A},12000,10800000,83000000000000000000,83,4.15,chain,2026-07-01T00:00:00.000Z`,
    );
  });

  it('leaves USD empty when the price feed is unavailable', () => {
    const line = rewardRowToCsvLine(makeRow(), null);
    const cols = line.split(',');
    expect(cols).toHaveLength(8);
    expect(cols[5]).toBe('');
  });

  it('builds a full CSV document with header, CRLF endings and a TOTAL row', () => {
    const csv = buildRewardsCsv(
      [
        makeRow({ epoch: 11999, checkpointBlock: 11999 * EPOCH_LENGTH, rewardWei: '83000000000000000000' }),
        makeRow({ epoch: 12000, rewardWei: '17000000000000000000' }),
      ],
      0.1,
    );

    const lines = csv.split('\r\n');
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(lines[0]).toBe(
      'address,epoch,checkpoint_block,reward_wei,reward_xdc,reward_usd,source,recorded_at',
    );
    expect(lines[1]).toContain('11999,10799100,83000000000000000000,83,8.30');
    expect(lines[2]).toContain('12000,10800000,17000000000000000000,17,1.70');
    // TOTAL row: bigint-exact wei sum + XDC/USD conversions
    expect(lines[3]).toBe('TOTAL,,,100000000000000000000,100,10.00,,');
  });

  it('emits header-only CSV for an empty ledger', () => {
    const csv = buildRewardsCsv([]);
    expect(csv).toBe(
      'address,epoch,checkpoint_block,reward_wei,reward_xdc,reward_usd,source,recorded_at\r\n',
    );
  });

  it('escapes hostile recorded_at/source strings in CSV output', () => {
    const hostile = makeRow({ recordedAt: '=HYPERLINK("http://evil"),x' });
    const line = rewardRowToCsvLine(hostile, null);
    expect(line).toContain('"=HYPERLINK(""http://evil""),x"');
  });
});
