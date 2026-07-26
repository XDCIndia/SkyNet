import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/clients/adoption/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ROWS = [
  { name: 'mn-01', chain_id: 50, client_type: null, client_version: 'XDC/mn-01/v2.8.0-stable-aaa/linux-amd64/go1.24' },
  { name: 'mn-02', chain_id: 50, client_type: null, client_version: 'XDC/mn-02/v2.7.1-stable-bbb/linux-amd64/go1.24' },
  { name: 'mn-03', chain_id: 51, client_type: null, client_version: 'besu/v24.1.0/linux-x86_64/openjdk-java-21' },
];

describe('GET /api/v1/clients/adoption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the per-chain adoption report', async () => {
    mockQuery
      .mockResolvedValueOnce(NODE_ROWS) // v_stats_nodes rows
      .mockResolvedValueOnce([          // snapshot first-seen rows
        { chain_id: 50, client_key: 'xdc', version: 'v2.8.0-stable-aaa', first_seen: '2026-07-01' },
      ]);

    const req = createMockRequest('GET', '/api/v1/clients/adoption');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.staleDays).toBe(7);
    expect(body.data.snapshotHistory).toBe(true);
    expect(body.data.chains).toHaveLength(2);

    const mainnet = body.data.chains.find((c: any) => c.chainId === 50);
    const xdc = mainnet.clients.find((c: any) => c.key === 'xdc');
    expect(xdc.count).toBe(2);
    expect(xdc.latestVersion).toBe('v2.8.0-stable-aaa');
    const old = xdc.versions.find((v: any) => v.version === 'v2.7.1-stable-bbb');
    expect(old.stale).toBe(true); // v2.8.0 first seen 2026-07-01, > 7 days ago
  });

  it('degrades gracefully when the snapshots table is missing', async () => {
    const err: any = new Error('relation "skynet.client_version_snapshots" does not exist');
    err.code = '42P01';
    mockQuery
      .mockResolvedValueOnce(NODE_ROWS)
      .mockRejectedValueOnce(err);

    const req = createMockRequest('GET', '/api/v1/clients/adoption');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.snapshotHistory).toBe(false);
    const mainnet = body.data.chains.find((c: any) => c.chainId === 50);
    expect(mainnet.clients.every((c: any) => c.versions.every((v: any) => !v.stale))).toBe(true);
  });

  it('filters by chain and clamps staleDays', async () => {
    mockQuery
      .mockResolvedValueOnce(NODE_ROWS.filter(r => r.chain_id === 51))
      .mockResolvedValueOnce([]);

    const req = createMockRequest('GET', '/api/v1/clients/adoption?chain=51&staleDays=9999');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.staleDays).toBe(90); // clamped to MAX_STALE_DAYS
    expect(body.data.chains).toHaveLength(1);
    expect(body.data.chains[0].chainId).toBe(51);
    // The node query must have been parameterized with the chain id.
    expect(mockQuery.mock.calls[0][1]).toEqual([51]);
  });

  it('rejects an invalid chain param', async () => {
    const req = createMockRequest('GET', '/api/v1/clients/adoption?chain=abc');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('handles database errors gracefully', async () => {
    mockQuery.mockRejectedValue(new Error('DB connection failed'));

    const req = createMockRequest('GET', '/api/v1/clients/adoption');
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.success).toBe(false);
  });
});
