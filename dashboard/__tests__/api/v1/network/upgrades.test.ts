import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/upgrades/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

// Fixtures: block 90045 = epoch 100 (900-block epochs).
const CHAIN_HEAD_ROWS = [
  { block_height: '90045', collected_at: '2026-01-01T00:00:10Z' },
  { block_height: '90044', collected_at: '2026-01-01T00:00:08Z' },
  { block_height: '90043', collected_at: '2026-01-01T00:00:06Z' },
];

const SNAPSHOT_ROWS = [
  { epoch: 99, address: 'xdcAAA' },
  { epoch: 99, address: 'xdcBBB' },
  { epoch: 100, address: 'xdcBBB' },
  { epoch: 100, address: 'xdcCCC' },
];

const UPGRADE_ROWS = [
  {
    id: 1,
    name: 'XDPoS 2.1 fork',
    network: 'mainnet',
    target_block: '90900',
    target_time: null,
    min_client_versions: { XDC: 'v2.6.8' },
    status: 'scheduled',
    notes: 'Mandatory upgrade',
  },
];

const NODE_VERSION_ROWS = [
  { node_id: 'n1', client_version: 'XDC/v2.6.8-stable/linux-amd64/go1.21.5', protocol_version: '65' },
  { node_id: 'n2', client_version: 'XDC/v2.4.0/linux-amd64/go1.20.1', protocol_version: '65' },
  { node_id: 'n3', client_version: 'XDC/v2.6.8-stable/linux-amd64/go1.21.5', protocol_version: '64' },
];

function mockHappyPath() {
  mockQuery
    .mockResolvedValueOnce({ rows: CHAIN_HEAD_ROWS })       // chain head
    .mockResolvedValueOnce({ rows: SNAPSHOT_ROWS })         // validator sets
    .mockResolvedValueOnce({ rows: UPGRADE_ROWS })          // protocol_upgrades
    .mockResolvedValueOnce({ rows: NODE_VERSION_ROWS });    // node versions
}

describe('GET /api/v1/network/upgrades', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    memDelPrefix('skynet:network-upgrades:');
  });

  it('returns epoch boundaries, validator-set diffs, and upgrade countdowns', async () => {
    mockHappyPath();

    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);

    const { data } = body;
    expect(data.available).toBe(true);
    expect(data.epoch.current).toBe(100);
    expect(data.epoch.currentBlock).toBe(90045);
    expect(data.epoch.avgBlockTime).toBeCloseTo(2, 1);

    // Epoch boundaries: newest first, current epoch flagged
    expect(data.epochBoundaries[0]).toMatchObject({
      epoch: 100, startBlock: 90000, isCurrent: true,
    });

    // Validator-set change between epochs 99 → 100
    expect(data.validatorSetChanges).toHaveLength(1);
    expect(data.validatorSetChanges[0]).toMatchObject({
      epoch: 100,
      added: ['xdcCCC'],
      removed: ['xdcAAA'],
      changed: true,
    });

    // Upgrade descriptor with countdown + adoption
    expect(data.upgrades).toHaveLength(1);
    const upgrade = data.upgrades[0];
    expect(upgrade.name).toBe('XDPoS 2.1 fork');
    expect(upgrade.status).toBe('active'); // within one epoch of target
    expect(upgrade.countdown.blocksRemaining).toBe(855);
    expect(upgrade.countdown.reached).toBe(false);
    expect(upgrade.adoption.totalNodes).toBe(3);
    expect(upgrade.adoption.readyNodes).toBe(2);
    expect(upgrade.adoption.adoptionPercent).toBeCloseTo(66.7, 1);
    expect(upgrade.adoption.staleNodes).toHaveLength(1);

    // Config detection from queryable node reports
    expect(data.config.protocolVersions).toContainEqual({ version: '65', count: 2 });
    expect(data.config.clientVersions[0]).toMatchObject({ count: 2 });
  });

  it('serves the per-epoch cache on a second request', async () => {
    mockHappyPath();
    await GET(createMockRequest('GET', '/api/v1/network/upgrades'));

    // Second request still probes the chain head, then hits the per-epoch cache
    mockQuery.mockResolvedValueOnce({ rows: CHAIN_HEAD_ROWS });
    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // 4 queries for the first request, 1 (chain head) for the cached second
    expect(mockQuery).toHaveBeenCalledTimes(5);
  });

  it('degrades gracefully when protocol_upgrades is missing (migration not applied)', async () => {
    const tableError = Object.assign(new Error('relation "skynet.protocol_upgrades" does not exist'), { code: '42P01' });
    mockQuery
      .mockResolvedValueOnce({ rows: CHAIN_HEAD_ROWS })
      .mockResolvedValueOnce({ rows: SNAPSHOT_ROWS })
      .mockRejectedValueOnce(tableError)
      .mockResolvedValueOnce({ rows: NODE_VERSION_ROWS });

    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.upgradesTableAvailable).toBe(false);
    expect(body.data.upgrades).toEqual([]);
    expect(body.data.epochBoundaries.length).toBeGreaterThan(0);
  });

  it('degrades gracefully when validator-set history is unavailable', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: CHAIN_HEAD_ROWS })
      .mockRejectedValueOnce(new Error('masternode_snapshots unavailable'))
      .mockResolvedValueOnce({ rows: UPGRADE_ROWS })
      .mockResolvedValueOnce({ rows: NODE_VERSION_ROWS });

    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.validatorSetChanges).toEqual([]);
    expect(body.data.upgrades).toHaveLength(1);
  });

  it('reports unavailable when no chain data exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.available).toBe(false);
    expect(body.data.upgrades).toEqual([]);
  });

  it('requires a valid token when Authorization is sent', async () => {
    const req = createMockRequest('GET', '/api/v1/network/upgrades', {
      headers: { Authorization: 'Bearer wrong_key' },
    });
    // api_keys DB lookup returns nothing
    const res = await GET(req);
    expect(res.status).toBe(401);
  });

  it('returns 500 on unexpected database failure', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));

    const res = await GET(createMockRequest('GET', '/api/v1/network/upgrades'));
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.success).toBe(false);
  });
});
