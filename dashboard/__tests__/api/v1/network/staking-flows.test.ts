import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/staking-flows/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const XDC = (n: number) => (BigInt(n) * 10n ** 18n).toString();

function decoded(args: Record<string, string>) {
  return {
    name: 'Vote',
    args: Object.entries(args).map(([name, value]) => ({ name, type: 'x', value })),
  };
}

describe('GET /api/v1/network/staking-flows (#675)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.STAKING_CHURN_ALERT_THRESHOLD;
  });

  it('returns an empty report when no staking events are indexed', async () => {
    mockQuery.mockResolvedValueOnce([]); // skynet.chain_logs join chain_blocks

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(true);
    expect(data.data.eventCount).toBe(0);
    expect(data.data.stakeInflowXdc).toBe(0);
    expect(data.data.churn).toEqual({ joins: 0, exits: 0, churnEvents: 0, churnRatePerDay: 0 });
    expect(data.data.churnAssessment.exceeded).toBe(false);
  });

  it('aggregates decoded staking events into flow metrics', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        event_name: 'Propose',
        decoded: decoded({ _candidate: '0xCandidateA', _cap: XDC(10_000_000) }),
        block_number: 100,
      },
      {
        event_name: 'Vote',
        decoded: decoded({ _voter: '0xVoter1', _candidate: '0xCandidateA', _cap: XDC(5_000) }),
        block_number: 101,
      },
      {
        event_name: 'Unvote',
        decoded: decoded({ _voter: '0xVoter1', _candidate: '0xCandidateA', _cap: XDC(2_000) }),
        block_number: 102,
      },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.eventCount).toBe(3);
    expect(data.data.stakeInflowXdc).toBe(10_005_000);
    expect(data.data.stakeOutflowXdc).toBe(2_000);
    expect(data.data.netStakeFlowXdc).toBe(10_003_000);
    expect(data.data.distinctCandidates).toBe(1);
    expect(data.data.churn).toEqual({ joins: 1, exits: 0, churnEvents: 1, churnRatePerDay: 1 });
    expect(data.data.churnAssessment.exceeded).toBe(false);
    // No churn breach → no alert insert attempted.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('fires a churn alert when churn meets the threshold', async () => {
    process.env.STAKING_CHURN_ALERT_THRESHOLD = '2';
    mockQuery
      .mockResolvedValueOnce([
        { event_name: 'Propose', decoded: decoded({ _candidate: '0xA' }), block_number: 100 },
        { event_name: 'Resign', decoded: decoded({ _owner: '0xO', _candidate: '0xB' }), block_number: 101 },
      ])
      .mockResolvedValueOnce(null); // skynet.alerts insert (deduped by fingerprint)

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.churn).toEqual({ joins: 1, exits: 1, churnEvents: 2, churnRatePerDay: 2 });
    expect(data.data.churnAssessment.exceeded).toBe(true);
    expect(data.data.churnAssessment.severity).toBe('warning');
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const [alertSql, alertParams] = mockQuery.mock.calls[1];
    expect(alertSql).toContain('INSERT INTO skynet.alerts');
    expect(alertSql).toContain("'masternode_churn'");
    expect(alertParams[0]).toBe('warning');
    expect(alertParams[3]).toMatch(/^masternode-churn:\d{4}-\d{2}-\d{2}T\d{2}$/);
  });

  it('still returns the report when alert delivery fails', async () => {
    process.env.STAKING_CHURN_ALERT_THRESHOLD = '2';
    mockQuery
      .mockResolvedValueOnce([
        { event_name: 'Propose', decoded: decoded({ _candidate: '0xA' }), block_number: 100 },
        { event_name: 'Propose', decoded: decoded({ _candidate: '0xB' }), block_number: 101 },
      ])
      .mockRejectedValueOnce(new Error('alerts table busy'));

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.churnAssessment.exceeded).toBe(true);
  });

  it('accepts a valid hours override and rejects invalid ones', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const ok = await GET(
      createMockRequest('GET', '/api/v1/network/staking-flows?hours=72', {
        headers: { 'x-dashboard-read': '1' },
      })
    );
    const okData = await ok.json();
    expect(ok.status).toBe(200);
    expect(okData.data.windowHours).toBe(72);

    for (const bad of ['0', '-5', '721', 'abc']) {
      const res = await GET(
        createMockRequest('GET', `/api/v1/network/staking-flows?hours=${bad}`, {
          headers: { 'x-dashboard-read': '1' },
        })
      );
      const data = await res.json();
      expect(res.status).toBe(400);
      expect(data.success).toBe(false);
    }
  });

  it('degrades to available:false when the chain-indexer tables are missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(false);
  });

  it('returns 500 when the events query fails unexpectedly', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });

  it('rejects requests carrying an invalid bearer token with 401', async () => {
    // GETs without an Authorization header are dashboard reads (allowed);
    // programmatic clients sending Authorization must authenticate. The DB
    // api_keys lookup misses (mocked pool returns no rows) → 401.
    const req = createMockRequest('GET', '/api/v1/network/staking-flows', {
      headers: { Authorization: 'Bearer wrong_key' },
    });
    const res = await GET(req);

    expect(res.status).toBe(401);
  });
});
