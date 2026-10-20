/**
 * xdc_masternode_* producer (#1164): flag gate, exposition format, label set,
 * cardinality cap, 15 s cache, and name parity with lib/prometheus.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const queryMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ query: queryMock, queryAll: vi.fn() }));

import {
  refreshMasternodeMetrics,
  resetMasternodeMetricsCache,
  masternodeSeriesCap,
  DEFAULT_MASTERNODE_SERIES_CAP,
} from '@/lib/masternode-metrics';
import { metricsRegistry } from '@/lib/metrics';
import {
  PROMETHEUS_QUERIES,
  MASTERNODE_JOB,
  FLEET_MASTERNODE_QUERIES,
  masternodeQueries,
  promMasternodeAddress,
} from '@/lib/prometheus';

const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
const ON: Record<string, string | undefined> = { METRICS_MASTERNODE_ENABLED: 'true' };

function mockDb(count: number, opts: { penaltiesMissing?: boolean } = {}) {
  queryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('masternode_snapshots')) {
      return {
        rows: Array.from({ length: count }, (_, i) => ({
          address: addr(i + 1),
          status: i % 10 === 0 ? 'penalized' : i < 108 ? 'active' : 'standby',
          stake_xdc: '10000000.00',
          epoch: 1234,
          round: 56,
        })),
      };
    }
    if (sql.includes('reward_ledger')) return { rows: [{ address: addr(1), rewards_xdc: '42.5' }] };
    if (sql.includes('penalty_events')) {
      if (opts.penaltiesMissing) throw new Error('relation "skynet.penalty_events" does not exist');
      return { rows: [{ address: addr(1), penalties: '3' }] };
    }
    if (sql.includes('sealing_stats')) {
      return { rows: [{ epoch: 1233, masternode: addr(1), assigned_slots: 10, missed_slots: 1 }] };
    }
    throw new Error(`unexpected sql ${sql}`);
  });
}

async function exposition(): Promise<string> {
  return metricsRegistry.metrics();
}
const lines = (text: string, name: string) =>
  text.split('\n').filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `));

beforeEach(() => {
  queryMock.mockReset();
  resetMasternodeMetricsCache();
});

describe('masternode metrics producer (#1164)', () => {
  it('does nothing and never touches the DB when the flag is off', async () => {
    await refreshMasternodeMetrics(Date.now(), {});
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('exports the consumer series names with address as the only label', async () => {
    mockDb(3);
    await refreshMasternodeMetrics(1_000_000, ON);
    const text = await exposition();

    expect(lines(text, 'xdc_masternode_status')).toHaveLength(3);
    expect(lines(text, 'xdc_masternode_stake_xdc')).toHaveLength(3);
    expect(lines(text, 'xdc_masternode_penalties')).toHaveLength(3);
    // only addr(1) has a sealing / reward row: others are omitted, not 0.
    expect(lines(text, 'xdc_masternode_rewards_total')).toHaveLength(1);
    const signing = lines(text, 'xdc_masternode_signing_rate');
    expect(signing).toHaveLength(1);
    expect(signing[0]).toMatch(/\} 90$/);
    expect(lines(text, 'xdc_masternode_round_timeouts')[0]).toMatch(/\} 1$/);
    expect(lines(text, 'xdc_chain_epoch_number')[0]).toMatch(/ 1234$/);
    expect(lines(text, 'xdc_chain_round')[0]).toMatch(/ 56$/);

    for (const l of lines(text, 'xdc_masternode_status')) {
      const labels = l.slice(l.indexOf('{') + 1, l.indexOf('}')).split(',').map((p) => p.split('=')[0]);
      expect(labels.sort()).toEqual(['address', 'process']); // process = registry default label
    }
    // penalized -> -1, active -> 1
    expect(text).toContain(`xdc_masternode_status{address="${addr(1)}",process="web"} -1`);
    expect(text).toContain(`xdc_masternode_status{address="${addr(2)}",process="web"} 1`);
  });

  it('consumer queries are address-pinned, target produced series on the producer job, and never bare', () => {
    const a = addr(1);
    const mq = masternodeQueries(`XDC${a.slice(2).toUpperCase()}`)!;
    const names = {
      signingRate: 'xdc_masternode_signing_rate',
      stakeAmount: 'xdc_masternode_stake_xdc',
      walletBalance: 'xdc_masternode_balance_xdc',
      totalRewards: 'xdc_masternode_rewards_total',
      penalties: 'xdc_masternode_penalties',
      masternodeStatus: 'xdc_masternode_status',
    } as const;
    for (const [k, metric] of Object.entries(names)) {
      expect(mq[k as keyof typeof names]).toBe(
        `max by (address) (${metric}{job="${MASTERNODE_JOB}",address="${a}"})`
      );
      expect(metricsRegistry.getSingleMetric(metric), metric).toBeDefined();
    }
    expect(MASTERNODE_JOB).toBe('skynet-dashboard'); // matches monitoring/prometheus.yml
    // result[0]-picking is gone: no bare masternode selectors remain as constants
    expect(JSON.stringify(PROMETHEUS_QUERIES)).not.toMatch(/xdc_masternode_/);
    expect(PROMETHEUS_QUERIES.epoch).toMatch(/^max\(xdc_chain_epoch_number/);
    for (const q of Object.values(FLEET_MASTERNODE_QUERIES)) expect(q).toMatch(/^(sum|avg|count)\(/);
  });

  it('sanitizes the address and refuses invalid ones', () => {
    expect(promMasternodeAddress(`0x${'AB'.repeat(20)}`)).toBe(`0x${'ab'.repeat(20)}`);
    expect(promMasternodeAddress('0xabc"} or vector(1) #')).toBeNull();
    expect(promMasternodeAddress('')).toBeNull();
    expect(promMasternodeAddress(null)).toBeNull();
    expect(masternodeQueries('nope')).toBeNull();
    // injection chars are stripped, and the result must still be a full address
    expect(promMasternodeAddress(`${addr(1)}"}`)).toBe(addr(1));
  });

  it('caps the series count at METRICS_MASTERNODE_MAX', async () => {
    mockDb(500);
    await refreshMasternodeMetrics(2_000_000, { ...ON, METRICS_MASTERNODE_MAX: '120' });
    expect(lines(await exposition(), 'xdc_masternode_status')).toHaveLength(120);
    const limitArg = queryMock.mock.calls.find((c) => String(c[0]).includes('masternode_snapshots'))![1][0];
    expect(limitArg).toBe(120);
  });

  it('default cap covers active + standby headroom', () => {
    expect(masternodeSeriesCap({})).toBe(DEFAULT_MASTERNODE_SERIES_CAP);
    expect(DEFAULT_MASTERNODE_SERIES_CAP).toBeGreaterThanOrEqual(108);
    expect(masternodeSeriesCap({ METRICS_MASTERNODE_MAX: 'abc' })).toBe(DEFAULT_MASTERNODE_SERIES_CAP);
  });

  it('caches for 15 s', async () => {
    mockDb(2);
    await refreshMasternodeMetrics(3_000_000, ON);
    const calls = queryMock.mock.calls.length;
    await refreshMasternodeMetrics(3_000_000 + 14_000, ON);
    expect(queryMock.mock.calls.length).toBe(calls);
    await refreshMasternodeMetrics(3_000_000 + 16_000, ON);
    expect(queryMock.mock.calls.length).toBeGreaterThan(calls);
  });

  it('omits penalties (not 0) when penalty_events is unavailable', async () => {
    mockDb(2, { penaltiesMissing: true });
    await refreshMasternodeMetrics(4_000_000, ON);
    expect(lines(await exposition(), 'xdc_masternode_penalties')).toHaveLength(0);
  });

  it('keeps serving the previous series when the snapshot query fails', async () => {
    mockDb(2);
    await refreshMasternodeMetrics(5_000_000, ON);
    queryMock.mockRejectedValue(new Error('db down'));
    await expect(refreshMasternodeMetrics(5_100_000, ON)).resolves.toBeUndefined();
    expect(lines(await exposition(), 'xdc_masternode_status')).toHaveLength(2);
  });
});
