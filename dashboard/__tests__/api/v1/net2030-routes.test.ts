/**
 * #1192 — route-level checks for net2030: xdpos-panel (G1), forks (G2),
 * bal-presence (G3) and the /api/v1/nodes chainId filter (G5). Fixtures come
 * from the public RPC (see __tests__/fixtures/net2030-rpc.ts); fetch and the
 * DB are mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.XDC_NET2030_RPC_URL = 'http://167.235.13.113:8530';
});
vi.mock('@/lib/auth', () => ({
  authenticateRequest: vi.fn(async () => ({ valid: true, permissions: ['admin'] })),
  unauthorizedResponse: vi.fn(),
  hasPermission: vi.fn(() => true),
  requirePermission: vi.fn(() => null),
  isDashboardReadRequest: vi.fn(() => true),
}));

import { GET as panelGet } from '@/app/api/v1/stats/xdpos-panel/route';
import { GET as forksGet } from '@/app/api/v1/stats/forks/route';
import { GET as balGet } from '@/app/api/v1/stats/bal-presence/route';
import { GET as nodesGet } from '@/app/api/v1/nodes/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';
import { NET2030_MASTERNODES } from '../../fixtures/net2030-rpc';

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue(undefined);
  for (const p of ['xdpos-live-quorum:', 'xdpos-observed-activity:', 'xdpos-missed-rounds:', 'xdpos-network-info:', 'xdpos-v2block:', 'xdpos-v2block-prev-sample:']) {
    memDelPrefix(p);
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('G1 GET /api/v1/stats/xdpos-panel?chainId=2030', () => {
  it('returns a measured validator set (6) and liveQuorum 4 of 6, matching the RPC list', async () => {
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body);
      const result = method === 'XDPoS_getMasternodesByNumber' ? NET2030_MASTERNODES : null;
      return { ok: true, status: 200, json: async () => ({ result }) } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    mockQuery.mockResolvedValueOnce({
      active: '6', standby: '0', penalized: '0', epoch: 114, as_of: '2026-10-20T00:00:00Z',
      addresses: NET2030_MASTERNODES.masternodes,
    });

    const res = await panelGet(createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=2030'));
    const { data } = await res.json();

    expect(data.validatorSet.measured).toBe(true);
    expect(data.validatorSet.value.active).toBe(6);
    expect(data.validatorSet.value.addresses).toEqual(NET2030_MASTERNODES.masternodes);
    expect(data.liveQuorum.measured).toBe(true);
    expect(data.liveQuorum.value).toMatchObject({ masternodeCount: 6, quorum: 4, blockNumber: 102953 });
    // the snapshot read is scoped to chain 2030, never mainnet
    expect(mockQuery.mock.calls[0][1]).toEqual([2030]);
    // every RPC call went to chain 2030's own endpoint
    expect(fetchMock.mock.calls.every((c) => c[0] === 'http://167.235.13.113:8530')).toBe(true);
  });

  it('is unmeasured (with a reason) when no snapshot rows exist yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ result: null }) }) as Response));
    mockQuery.mockResolvedValueOnce({ active: '0', standby: '0', penalized: '0', epoch: null, as_of: null, addresses: null });
    const { data } = await (await panelGet(createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=2030'))).json();
    expect(data.validatorSet.measured).toBe(false);
    expect(data.validatorSet.reason).toBeTruthy();
  });
});

describe('G2 GET /api/v1/stats/forks', () => {
  it('2030: Amsterdam active, Prague 6,300 and Osaka 6,750 in the schedule', async () => {
    mockQuery.mockResolvedValueOnce({ tip: '102953' });
    const { data } = await (await forksGet(createMockRequest('GET', '/api/v1/stats/forks?chainId=2030'))).json();
    expect(data.active).toMatchObject({ name: 'Amsterdam', block: 50400 });
    expect(data.next).toBeNull();
    const by = Object.fromEntries(data.schedule.map((u: any) => [u.name, u]));
    expect(by.Prague).toMatchObject({ block: 6300, status: 'active' });
    expect(by.Osaka).toMatchObject({ block: 6750, status: 'active' });
    expect(mockQuery.mock.calls[0][1]).toEqual([2030]);
  });

  it('no stats_blocks rows -> no active fork claimed', async () => {
    mockQuery.mockResolvedValueOnce(undefined);
    const { data } = await (await forksGet(createMockRequest('GET', '/api/v1/stats/forks?chainId=2030'))).json();
    expect(data.tip).toBeNull();
    expect(data.active).toBeNull();
  });

  it('private chains without a dedicated schedule receive the latest private template', async () => {
    mockQuery.mockResolvedValueOnce(undefined);
    const { data } = await (await forksGet(createMockRequest('GET', '/api/v1/stats/forks?chainId=747'))).json();
    expect(data.label).toBe('Default: latest private');
    expect(data.schedule[0]).toMatchObject({ name: 'Homestead', block: 1 });
    expect(data.active).toBeNull();
    expect(mockQuery.mock.calls[0][1]).toEqual([747]);
  });

  it('unscheduled chain -> schedule null, no DB read; bad chainId -> 400', async () => {
    const res = await forksGet(createMockRequest('GET', '/api/v1/stats/forks?chainId=701522068'));
    expect((await res.json()).data.schedule).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
    expect((await forksGet(createMockRequest('GET', '/api/v1/stats/forks'))).status).toBe(400);
  });
});

describe('G3 GET /api/v1/stats/bal-presence', () => {
  it('blocks >= 50,400 show BAL, blocks < 50,400 show pre-fork', async () => {
    mockQuery.mockResolvedValueOnce([
      { block_number: '102953', has_bal: true, bal_hash: '0xabc' },
      { block_number: '50400', has_bal: true, bal_hash: '0xdef' },
      { block_number: '50399', has_bal: false, bal_hash: null },
      { block_number: '50336', has_bal: false, bal_hash: null },
    ]);
    const { data } = await (await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=2030&limit=200'))).json();
    expect(data.amsterdamBlock).toBe(50400);
    expect(data.blocks.map((b: any) => b.state)).toEqual(['present', 'present', 'pre-fork', 'pre-fork']);
    expect(data.summary).toEqual({ present: 2, missing: 0, 'pre-fork': 2 });
    expect(mockQuery.mock.calls[0][1]).toEqual([2030, 200]);
  });

  it('a post-fork header without the field is reported missing, never present', async () => {
    mockQuery.mockResolvedValueOnce([{ block_number: '60000', has_bal: false, bal_hash: null }]);
    const { data } = await (await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=2030'))).json();
    expect(data.blocks[0].state).toBe('missing');
  });

  it('chains without an Amsterdam block return null data and read nothing', async () => {
    const { data } = await (await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=50'))).json();
    expect(data).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('caps limit and rejects a bad chainId', async () => {
    mockQuery.mockResolvedValueOnce([]);
    await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=2030&limit=999999'));
    expect(mockQuery.mock.calls[0][1]).toEqual([2030, 1000]);
    expect((await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=x'))).status).toBe(400);
  });
});

describe('G5 GET /api/v1/nodes?chainId=', () => {
  const nodeParams = () => (mockQuery.mock.calls[0][1] as unknown[]).slice(0, 1);

  beforeEach(() => {
    mockQuery.mockResolvedValue({ total: '0', rows: [] });
  });

  it('chainId=2030 filters on network chain-2030', async () => {
    const res = await nodesGet(createMockRequest('GET', '/api/v1/nodes?chainId=2030'));
    expect(res.status).toBe(200);
    expect(nodeParams()).toEqual(['chain-2030']);
    expect(String(mockQuery.mock.calls[0][0])).toContain('n.network = $1');
  });

  it('chainId 50 / 51 map to the plain names', async () => {
    await nodesGet(createMockRequest('GET', '/api/v1/nodes?chainId=50'));
    expect(nodeParams()).toEqual(['mainnet']);
    mockQuery.mockClear();
    await nodesGet(createMockRequest('GET', '/api/v1/nodes?chainId=51'));
    expect(nodeParams()).toEqual(['apothem']);
  });

  it('explicit ?network= still wins and no param still means all', async () => {
    await nodesGet(createMockRequest('GET', '/api/v1/nodes?chainId=2030&network=apothem'));
    expect(nodeParams()).toEqual(['apothem']);
    mockQuery.mockClear();
    await nodesGet(createMockRequest('GET', '/api/v1/nodes'));
    expect(String(mockQuery.mock.calls[0][0])).not.toContain('n.network =');
  });

  it('an invalid chainId is a 400, not "all chains"', async () => {
    const res = await nodesGet(createMockRequest('GET', '/api/v1/nodes?chainId=abc'));
    expect(res.status).toBe(400);
  });
});
