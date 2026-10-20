import { describe, it, expect } from 'vitest';
import {
  buildFleetRewardsCsv,
  buildRewardsCsv,
  buildRewardsPdf,
  checkpointBlockForEpoch,
  computeExpectedRewardWei,
  computeRewardTotals,
  computeShortfallPct,
  csvEscapeField,
  detectRewardShortfall,
  EPOCH_LENGTH,
  normalizeAddress,
  parseEpochRewardForAddress,
  parseEpochRewardsMap,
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

  it('serializes a row with all 13 columns', () => {
    const line = rewardRowToCsvLine(makeRow({ expectedRewardWei: '100000000000000000000' }), '4.15');
    expect(line).toBe(
      `${MN_A},12000,10800000,83000000000000000000,83,4.15,100000000000000000000,17.00,chain,2026-07-01T00:00:00.000Z,,,`,
    );
  });

  it('leaves USD empty when the price feed is unavailable', () => {
    const line = rewardRowToCsvLine(makeRow(), null);
    const cols = line.split(',');
    expect(cols).toHaveLength(13);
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
      'address,epoch,checkpoint_block,reward_wei,reward_xdc,reward_usd,expected_wei,shortfall_pct,source,recorded_at,reward_date,price_usd,price_source',
    );
    expect(lines[1]).toContain('11999,10799100,83000000000000000000,83,8.30');
    expect(lines[2]).toContain('12000,10800000,17000000000000000000,17,1.70');
    // TOTAL row: bigint-exact wei sum + XDC/USD conversions
    expect(lines[3]).toBe('TOTAL,,,100000000000000000000,100,10.00,,,,,,,');
  });

  it('emits header-only CSV for an empty ledger', () => {
    const csv = buildRewardsCsv([]);
    expect(csv).toBe(
      'address,epoch,checkpoint_block,reward_wei,reward_xdc,reward_usd,expected_wei,shortfall_pct,source,recorded_at,reward_date,price_usd,price_source\r\n',
    );
  });

  it('escapes hostile recorded_at/source strings in CSV output', () => {
    const hostile = makeRow({ recordedAt: '=HYPERLINK("http://evil"),x' });
    const line = rewardRowToCsvLine(hostile, null);
    expect(line).toContain('"=HYPERLINK(""http://evil""),x"');
  });
});

describe('reward-ledger: expected-vs-actual shortfall detection', () => {
  it('parses a full epoch reward map across result shapes', () => {
    const map = parseEpochRewardsMap({
      rewards: {
        [MN_A]: '0x480c9d4a8000000',
        ['0X' + MN_B.slice(2).toUpperCase()]: { reward: '83000000000000000000' },
        '0x3333333333333333333333333333333333333333': 1000,
        '0x4444444444444444444444444444444444444444': 'garbage',
      },
    });
    expect(map.get(MN_A)).toBe(BigInt('0x480c9d4a8000000').toString());
    expect(map.get(MN_B)).toBe('83000000000000000000');
    expect(map.get('0x3333333333333333333333333333333333333333')).toBe('1000');
    expect(map.has('0x4444444444444444444444444444444444444444')).toBe(false);
  });

  it('returns an empty map for malformed results', () => {
    expect(parseEpochRewardsMap(null).size).toBe(0);
    expect(parseEpochRewardsMap('junk').size).toBe(0);
    expect(parseEpochRewardsMap({ rewards: null }).size).toBe(0);
  });

  it('computes the truncated-mean expectation over the epoch reward map', () => {
    const map = new Map([
      [MN_A, '100000000000000000000'], // 100 XDC
      [MN_B, '90000000000000000000'], // 90 XDC
      ['0x3333333333333333333333333333333333333333', '1'], // 1 wei
    ]);
    // (100e18 + 90e18 + 1) / 3 = 63.333...e18, truncated
    expect(computeExpectedRewardWei(map)).toBe(
      ((100000000000000000000n + 90000000000000000000n + 1n) / 3n).toString(),
    );
    expect(computeExpectedRewardWei(new Map())).toBeNull();
  });

  it('flags a shortfall when actual is below (100 - threshold)% of expected', () => {
    // 83 vs expected 100 -> 17% shortfall; flagged at threshold 10, not at 25
    expect(detectRewardShortfall('83000000000000000000', '100000000000000000000', 10)).toEqual({
      shortfallWei: '17000000000000000000',
      shortfallPct: 17,
    });
    expect(
      detectRewardShortfall('83000000000000000000', '100000000000000000000', 25),
    ).toBeNull();
  });

  it('flags the "expected ~X, received 0" case as a 100% shortfall', () => {
    const hit = detectRewardShortfall('0', '83000000000000000000', 25);
    expect(hit?.shortfallPct).toBe(100);
    expect(hit?.shortfallWei).toBe('83000000000000000000');
  });

  it('handles the boundary exactly at the threshold (not flagged)', () => {
    // exactly 25% below -> NOT flagged (flag is strictly more-than-threshold)
    expect(detectRewardShortfall('75', '100', 25)).toBeNull();
    // one wei more below -> flagged
    expect(detectRewardShortfall('74', '100', 25)?.shortfallPct).toBe(26);
  });

  it('never flags on missing/zero expectation or hostile input', () => {
    expect(detectRewardShortfall('0', null)).toBeNull();
    expect(detectRewardShortfall('0', '0')).toBeNull();
    expect(detectRewardShortfall('junk', '100')).toBeNull();
    expect(detectRewardShortfall('10', 'junk')).toBeNull();
    expect(detectRewardShortfall('0', '100', 0)).toBeNull();
    expect(detectRewardShortfall('0', '100', 101)).toBeNull();
    expect(detectRewardShortfall('0', '100', NaN)).toBeNull();
  });

  it('computes the below-expectation percentage for reporting (no threshold)', () => {
    expect(computeShortfallPct('83000000000000000000', '100000000000000000000')).toBe(17);
    expect(computeShortfallPct('0', '100')).toBe(100);
    expect(computeShortfallPct('100', '100')).toBeNull(); // met expectation
    expect(computeShortfallPct('120', '100')).toBeNull(); // exceeded
    expect(computeShortfallPct('10', null)).toBeNull();
    expect(computeShortfallPct('10', '0')).toBeNull();
    expect(computeShortfallPct('junk', '100')).toBeNull();
  });
});

describe('reward-ledger: fleet consolidated export', () => {
  it('groups rows per address with SUBTOTAL rows and a grand TOTAL', () => {
    const byAddress = new Map<string, EpochReward[]>([
      [MN_B, [makeRow({ address: MN_B, rewardWei: '10000000000000000000' })]],
      [
        MN_A,
        [
          makeRow({ epoch: 11999, checkpointBlock: 11999 * EPOCH_LENGTH, rewardWei: '83000000000000000000' }),
          makeRow({ rewardWei: '17000000000000000000' }),
        ],
      ],
    ]);

    const csv = buildFleetRewardsCsv(byAddress, 0.1);
    const lines = csv.split('\r\n').filter(Boolean);

    // header + 2 MN_A rows + subtotal + 1 MN_B row + subtotal + grand total
    expect(lines).toHaveLength(7);
    expect(lines[0]?.startsWith('address,epoch,')).toBe(true);
    // MN_A sorts before MN_B
    expect(lines[1]?.startsWith(MN_A)).toBe(true);
    expect(lines[3]).toBe(
      `SUBTOTAL ${MN_A},2 epochs,,100000000000000000000,100,10.00,,,,epochs 11999-12000,,,`,
    );
    expect(lines[4]?.startsWith(MN_B)).toBe(true);
    expect(lines[5]?.startsWith(`SUBTOTAL ${MN_B},1 epochs`)).toBe(true);
    expect(lines[6]).toBe('TOTAL,3 epochs,,110000000000000000000,110,11.00,,,,,,,');
  });

  it('emits header-only CSV for an empty fleet', () => {
    const csv = buildFleetRewardsCsv(new Map([[MN_A, []]]));
    expect(csv.split('\r\n').filter(Boolean)).toHaveLength(1);
  });
});

describe('reward-ledger: PDF export', () => {
  it('builds a valid single-node PDF statement', () => {
    const pdf = buildRewardsPdf(
      new Map([[MN_A, [makeRow({ expectedRewardWei: '100000000000000000000' })]]]),
      { subject: `Masternode ${MN_A}`, priceUsd: 0.05, priceSource: 'coingecko', generatedAt: '2026-07-26T00:00:00.000Z' },
    );
    const text = pdf.toString('latin1');

    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('%%EOF');
    expect(text).toContain('/BaseFont /Courier');
    // Statement content: subject, fiat provenance (parens are PDF-escaped), epoch row, total
    expect(text).toContain('XDC SkyNet - Operator Reward Statement');
    expect(text).toContain(`Masternode ${MN_A}`);
    expect(text).toContain('XDC/USD: 0.05 \\(source: coingecko\\)');
    expect(text).toContain('12000');
    expect(text).toContain('TOTAL  1 epochs  83 XDC  $4.15');
  });

  it('notes when the fiat rate is unavailable', () => {
    const pdf = buildRewardsPdf(new Map([[MN_A, [makeRow()]]]), {
      subject: 'test',
      priceUsd: null,
    });
    expect(pdf.toString('latin1')).toContain('XDC/USD: unavailable - USD values omitted');
  });

  it('adds a FLEET TOTAL line for multi-node exports and paginates', () => {
    const rows = Array.from({ length: 200 }, (_, i) =>
      makeRow({ epoch: 10000 + i, checkpointBlock: (10000 + i) * EPOCH_LENGTH }),
    );
    const pdf = buildRewardsPdf(
      new Map([
        [MN_A, rows],
        [MN_B, [makeRow({ address: MN_B })]],
      ]),
      { subject: 'Fleet (2 nodes)', priceUsd: null },
    );
    const text = pdf.toString('latin1');
    expect(text).toContain('FLEET TOTAL  2 nodes  201 epochs');
    // 200+ rows cannot fit on one page -> multiple /Type /Page objects
    const pageCount = (text.match(/\/Type \/Page[^s]/g) ?? []).length;
    expect(pageCount).toBeGreaterThan(1);
  });
});
