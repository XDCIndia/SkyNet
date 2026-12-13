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
  it('is unmeasured (with a reason) when no snapshot rows exist yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ result: null }) }) as Response));
    mockQuery.mockResolvedValueOnce({ active: '0', standby: '0', penalized: '0', epoch: null, as_of: null, addresses: null });
    const { data } = await (await panelGet(createMockRequest('GET', '/api/v1/stats/xdpos-panel?chainId=2030'))).json();
    expect(data.validatorSet.measured).toBe(false);
    expect(data.validatorSet.reason).toBeTruthy();
  });
});

describe('G2 GET /api/v1/stats/forks', () => {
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
  it('chains without an Amsterdam block return null data and read nothing', async () => {
    const { data } = await (await balGet(createMockRequest('GET', '/api/v1/stats/bal-presence?chainId=50'))).json();
    expect(data).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a bad chainId', async () => {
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
