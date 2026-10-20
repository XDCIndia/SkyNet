/**
 * Tests for the #430 public validator health scorecard API:
 * GET /api/v1/validators/health-scorecard — merges sealing uptime
 * (skynet.sealing_stats), penalty history (skynet.penalty_events) and the
 * live XDPoS masternode set into a composite A-F health score per
 * validator. The DB layer and the chain read are mocked; the scoring math
 * is covered by __tests__/lib/validator-health-scorecard.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/validators/health-scorecard/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { fetchMasternodeData } from '@/lib/masternode';

vi.mock('@/lib/masternode', () => ({
  fetchMasternodeData: vi.fn(),
}));

const mockChain = vi.mocked(fetchMasternodeData);

const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);
const MN_C = '0x' + 'cc'.repeat(20);

function sealingRow(masternode: string, assigned: number, missed: number) {
  return {
    masternode,
    assigned_slots: assigned,
    sealed_slots: assigned - missed,
    missed_slots: missed,
  };
}

function liveInfo(address: string, status: 'active' | 'standby' | 'penalized') {
  return {
    address,
    xdcAddress: 'xdc' + address.slice(2),
    status,
    stake: '10,000,000.00',
    owner: '0x' + 'dd'.repeat(20),
  };
}

function chainData() {
  return {
    epoch: 12451,
    round: 0,
    blockNumber: 11_205_900,
    masternodes: [liveInfo(MN_A, 'active'), liveInfo(MN_B, 'active')],
    standbynodes: [],
    penalized: [liveInfo(MN_C, 'penalized')],
    totalStaked: 30_000_000n * 10n ** 18n,
    nakamotoCoefficient: 2,
  };
}

/** Queue the two read queries the route makes in order: sealing, penalties. */
function mockReads({
  sealingRows = [] as any[],
  penaltyRows = [] as any[],
} = {}) {
  mockQuery.mockResolvedValueOnce(sealingRows);
  mockQuery.mockResolvedValueOnce(penaltyRows);
}

function readRequest(url = '/api/v1/validators/health-scorecard') {
  return createMockRequest('GET', url, { headers: { 'x-dashboard-read': '1' } });
}

describe('GET /api/v1/validators/health-scorecard (#430)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
    mockChain.mockResolvedValue(chainData() as any);
  });

  it('returns ranked scorecards merged from sealing, penalties and live status', async () => {
    mockReads({
      sealingRows: [sealingRow(MN_A, 14_400, 0), sealingRow(MN_B, 14_400, 720)],
      penaltyRows: [{ address: MN_C, penalized_count: '2' }],
    });

    const res = await GET(readRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('ok');
    expect(body.data.storageReady).toBe(true);
    expect(body.data.penaltiesReady).toBe(true);
    expect(body.data.chainAvailable).toBe(true);
    expect(body.data.epoch).toBe(12451);
    expect(body.data.window).toEqual({ days: 30, epochs: 1440 });

    const validators = body.data.validators;
    expect(validators).toHaveLength(3);
    // Best first: perfect MN_A, then MN_B (95% uptime), then penalized MN_C.
    expect(validators[0].masternode).toBe(MN_A);
    expect(validators[0].rank).toBe(1);
    expect(validators[0].grade).toBe('A');
    expect(validators[0].uptimePct).toBe(100);
    expect(validators[0].stake).toBe('10,000,000.00');

    expect(validators[1].masternode).toBe(MN_B);
    expect(validators[1].uptimePct).toBe(95);

    const penalized = validators[2];
    expect(penalized.masternode).toBe(MN_C);
    expect(penalized.status).toBe('penalized');
    expect(penalized.components.penalties.score).toBe(0);
    expect(penalized.grade).not.toBe('A');

    expect(body.data.summary.validatorCount).toBe(3);
    expect(body.data.summary.penalizedCount).toBe(1);
  });

  it('honors the days parameter in both read queries', async () => {
    mockReads();

    const res = await GET(readRequest('/api/v1/validators/health-scorecard?days=7'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.window).toEqual({ days: 7, epochs: 336 });

    const [sealingSql, sealingParams] = mockQuery.mock.calls[0];
    expect(sealingSql).toContain('FROM skynet.sealing_stats');
    expect(sealingParams[0]).toBe(336);

    const [penaltySql, penaltyParams] = mockQuery.mock.calls[1];
    expect(penaltySql).toContain('FROM skynet.penalty_events');
    expect(penaltyParams[0]).toBe(7);
  });

  it('filters to a single address and still returns a neutral row without data', async () => {
    mockReads();

    const res = await GET(
      readRequest(`/api/v1/validators/health-scorecard?address=${MN_B}`),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.validators).toHaveLength(1);
    expect(body.data.validators[0].masternode).toBe(MN_B);
    // Live-active with no sealing/penalty evidence still scores well.
    expect(body.data.validators[0].grade).toBe('A');

    // #1156: the address filter is applied after merging so percentiles still
    // rank against the whole set — the SQL is no longer address-bound.
    const [, sealingParams] = mockQuery.mock.calls[0];
    expect(sealingParams).toHaveLength(1);
  });

  it('rejects invalid days and address filters with 400', async () => {
    for (const url of [
      '/api/v1/validators/health-scorecard?days=0',
      '/api/v1/validators/health-scorecard?days=91',
      '/api/v1/validators/health-scorecard?days=abc',
      '/api/v1/validators/health-scorecard?address=not-an-address',
    ]) {
      const res = await GET(readRequest(url));
      expect(res.status).toBe(400);
    }
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockChain).not.toHaveBeenCalled();
  });

  it('degrades to storageReady=false when sealing_stats is not migrated', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' }),
    );
    mockQuery.mockResolvedValueOnce([]); // penalties

    const res = await GET(readRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.storageReady).toBe(false);
    // Uptime evidence is omitted but live status still produces a scorecard.
    const first = body.data.validators.find((v: any) => v.masternode === MN_A);
    expect(first.uptimePct).toBeNull();
    expect(first.components.uptime.score).toBeNull();
    expect(first.score).toBeGreaterThan(0);
  });

  it('degrades to penaltiesReady=false when penalty_events is not migrated', async () => {
    mockQuery.mockResolvedValueOnce([sealingRow(MN_A, 100, 0)]); // sealing
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' }),
    );

    const res = await GET(readRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.penaltiesReady).toBe(false);
    const penalized = body.data.validators.find((v: any) => v.masternode === MN_C);
    // Live penalized status still zeroes the penalty component.
    expect(penalized.components.penalties.score).toBe(0);
  });

  it('degrades to chainAvailable=false with neutral status when the RPC is down', async () => {
    mockChain.mockRejectedValueOnce(new Error('RPC unreachable'));
    mockReads({ sealingRows: [sealingRow(MN_A, 100, 0)] });

    const res = await GET(readRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.chainAvailable).toBe(false);
    expect(body.data.epoch).toBeNull();
    const first = body.data.validators.find((v: any) => v.masternode === MN_A);
    expect(first.status).toBe('unknown');
    expect(first.components.status.score).toBe(50);
  });

  it('answers no_data when no source has any validator', async () => {
    mockChain.mockResolvedValueOnce({
      epoch: 1,
      round: 0,
      blockNumber: 900,
      masternodes: [],
      standbynodes: [],
      penalized: [],
      totalStaked: 0n,
      nakamotoCoefficient: 0,
    } as any);
    mockReads();

    const res = await GET(readRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.status).toBe('no_data');
    expect(body.data.validators).toEqual([]);
    expect(body.data.summary.validatorCount).toBe(0);
  });
});
