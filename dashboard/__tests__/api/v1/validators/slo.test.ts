import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/validators/slo/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);

function row(masternode: string, assigned: number, missed: number) {
  return {
    masternode,
    assigned_slots: assigned,
    sealed_slots: assigned - missed,
    missed_slots: missed,
  };
}

/**
 * Queue the four read queries the route makes in order:
 * SLO config, compliance-window aggregate, fast-window, slow-window.
 * Alert writes afterwards fall through to the default resolved value.
 */
function mockReads({
  configRows = [] as any[],
  windowRows = [] as any[],
  fastRows = [] as any[],
  slowRows = [] as any[],
} = {}) {
  mockQuery.mockResolvedValueOnce(configRows);
  mockQuery.mockResolvedValueOnce(windowRows);
  mockQuery.mockResolvedValueOnce(fastRows);
  mockQuery.mockResolvedValueOnce(slowRows);
}

function dashboardGet(url: string) {
  return createMockRequest('GET', url, { headers: { 'x-dashboard-read': '1' } });
}

describe('GET /api/v1/validators/slo (#639)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
  });

  it('returns error budgets and burn rates sorted worst-first', async () => {
    mockReads({
      windowRows: [row(MN_A, 14_400, 10), row(MN_B, 14_400, 100)],
      fastRows: [row(MN_A, 360, 0), row(MN_B, 360, 20)],
      slowRows: [row(MN_A, 4320, 2), row(MN_B, 4320, 60)],
    });

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.status).toBe('ok');
    expect(data.data.storageReady).toBe(true);
    expect(data.data.config.source).toBe('env');
    expect(data.data.config.targetPct).toBe(99.5);

    const [first, second] = data.data.validators;
    // MN_B burns ~11.1 fast / ~2.8 slow -> warning, sorted ahead of healthy MN_A.
    expect(first.masternode).toBe(MN_B);
    expect(first.burnRate.severity).toBe('warning');
    expect(first.budget.budgetSlots).toBe(72); // 14400 * 0.5%
    expect(second.masternode).toBe(MN_A);
    expect(second.burnRate.severity).toBe('ok');

    expect(data.data.summary.validatorCount).toBe(2);
    expect(data.data.summary.alertingValidators).toBe(1);
    expect(data.data.summary.worstSeverity).toBe('warning');
  });

  it('upserts a deduped alert for warning validators and resolves ok ones', async () => {
    mockReads({
      windowRows: [row(MN_A, 14_400, 10), row(MN_B, 14_400, 100)],
      fastRows: [row(MN_A, 360, 0), row(MN_B, 360, 20)],
      slowRows: [row(MN_A, 4320, 2), row(MN_B, 4320, 60)],
    });

    await GET(dashboardGet('/api/v1/validators/slo'));

    const inserts = mockQuery.mock.calls.filter(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO skynet.alerts'),
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1][0]).toBe('warning');
    expect(inserts[0][1][3]).toBe(`validator-slo-burn-${MN_B}`);
    expect(inserts[0][1][4]).toBe('validator-slo-burn');

    const resolves = mockQuery.mock.calls.filter(
      (c) => typeof c[0] === 'string' && c[0].includes("SET status = 'resolved'"),
    );
    expect(resolves).toHaveLength(1);
    expect(resolves[0][1][0]).toBe(`validator-slo-burn-${MN_A}`);
  });

  it('pages critical when both burn windows confirm the fast threshold', async () => {
    mockReads({
      windowRows: [row(MN_B, 14_400, 400)],
      fastRows: [row(MN_B, 360, 40)],  // burn ~22.2
      slowRows: [row(MN_B, 4320, 300)], // burn ~13.9
    });

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(data.data.validators[0].burnRate.severity).toBe('critical');
    expect(data.data.summary.worstSeverity).toBe('critical');

    const insert = mockQuery.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('INSERT INTO skynet.alerts'),
    );
    expect(insert[1][0]).toBe('critical');
  });

  it('prefers DB config rows over env defaults', async () => {
    mockReads({
      configRows: [
        {
          scope: 'network',
          target_pct: '99.90',
          window_days: 14,
          fast_burn_threshold: '6.00',
          slow_burn_threshold: '1.50',
        },
      ],
      windowRows: [row(MN_A, 14_400, 10)],
    });

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(data.data.config).toMatchObject({
      targetPct: 99.9,
      windowDays: 14,
      fastBurnThreshold: 6,
      slowBurnThreshold: 1.5,
      source: 'db',
    });
  });

  it('lets query params override the configured target and window', async () => {
    mockReads({ windowRows: [row(MN_A, 14_400, 10)] });

    const res = await GET(dashboardGet('/api/v1/validators/slo?target=99.9&days=7'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.config.targetPct).toBe(99.9);
    expect(data.data.config.windowDays).toBe(7);
  });

  it('filters to a single validated masternode', async () => {
    mockReads({ windowRows: [row(MN_B, 14_400, 100)] });

    const res = await GET(
      dashboardGet(`/api/v1/validators/slo?masternode=xdc${'bb'.repeat(20)}`),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.validators).toHaveLength(1);
    expect(data.data.validators[0].masternode).toBe(MN_B);
  });

  it('rejects an invalid masternode address', async () => {
    const res = await GET(dashboardGet('/api/v1/validators/slo?masternode=not-an-address'));
    expect(res.status).toBe(400);
  });

  it('rejects invalid target / days params', async () => {
    expect((await GET(dashboardGet('/api/v1/validators/slo?target=100'))).status).toBe(400);
    expect((await GET(dashboardGet('/api/v1/validators/slo?days=0'))).status).toBe(400);
    expect((await GET(dashboardGet('/api/v1/validators/slo?days=91'))).status).toBe(400);
  });

  it('rejects an invalid API key when one is presented', async () => {
    const res = await GET(
      createAuthenticatedRequest('GET', '/api/v1/validators/slo', { apiKey: 'wrong_key' }),
    );
    expect(res.status).toBe(401);
  });

  it('reports no_data when no sealing stats exist', async () => {
    mockReads();

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.status).toBe('no_data');
    expect(data.data.validators).toEqual([]);
    expect(data.data.summary.validatorCount).toBe(0);
    expect(data.data.summary.worstSeverity).toBe('ok');
  });

  it('degrades gracefully when the sealing_stats table does not exist yet', async () => {
    mockQuery.mockResolvedValueOnce([]); // config lookup
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.sealing_stats" does not exist'),
    );

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.status).toBe('no_data');
    expect(data.data.validators).toEqual([]);
  });

  it('falls back to env config when the config table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.validator_slo_configs" does not exist'),
    );
    mockQuery.mockResolvedValueOnce([row(MN_A, 14_400, 10)]); // window
    mockQuery.mockResolvedValueOnce([]); // fast
    mockQuery.mockResolvedValueOnce([]); // slow

    const res = await GET(dashboardGet('/api/v1/validators/slo'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.config.source).toBe('env');
    expect(data.data.validators).toHaveLength(1);
  });
});
