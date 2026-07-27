import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/decentralization/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/decentralization (#434)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty report when nothing is reporting', async () => {
    // collectDecentralizationInputs: nodes, peers, stakes; then history SELECT.
    mockQuery
      .mockResolvedValueOnce([]) // v_stats_nodes
      .mockResolvedValueOnce([]) // peer_snapshots
      .mockResolvedValueOnce([]) // masternode_snapshots
      .mockResolvedValueOnce([]); // history

    const req = createMockRequest('GET', '/api/v1/network/decentralization', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.stake).toBeNull();
    expect(data.data.geo.total).toBe(0);
    expect(data.data.clients.totalNodes).toBe(0);
    expect(data.data.history).toEqual([]);
    expect(data.data.historyAvailable).toBe(true);
  });

  it('computes the report from live inputs', async () => {
    mockQuery
      .mockResolvedValueOnce([
        { client_type: 'xdc', client_version: 'XDC/v2.7.1/linux-amd64/go1.24' },
        { client_type: 'besu', client_version: 'besu/v24.1.0/linux-x86_64/openjdk-java-21' },
      ])
      .mockResolvedValueOnce([
        { peer_enode: 'e1', country: 'US', asn: 'AS1' },
        { peer_enode: 'e2', country: 'DE', asn: 'AS2' },
      ])
      .mockResolvedValueOnce([
        { address: '0xabc', stake_xdc: '10000000' },
        { address: '0xdef', stake_xdc: '10000000' },
        { address: '0x123', stake_xdc: '10000000' },
      ])
      .mockResolvedValueOnce([
        {
          snapshot_day: '2026-07-25',
          masternode_count: 3,
          nakamoto_coefficient: 2,
          supermajority_coefficient: 3,
          stake_gini: 0,
          geo_hhi: 0.5,
          asn_hhi: 0.5,
          dominant_client: 'XDC',
          dominant_client_share: 0.5,
          censorship_score: 72,
        },
      ]);

    const req = createMockRequest('GET', '/api/v1/network/decentralization?days=30', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.clients.totalNodes).toBe(2);
    expect(data.data.geo.total).toBe(2);
    expect(data.data.stake.masternodeCount).toBe(3);
    expect(data.data.stake.nakamotoCoefficient).toBe(2); // >1/3 of 30M
    expect(data.data.censorshipResistance.score).toBeGreaterThan(0);
    expect(data.data.history).toHaveLength(1);
    expect(data.data.history[0].censorshipScore).toBe(72);
    expect(data.data.history[0].day).toBe('2026-07-25');
  });

  it('degrades gracefully when the snapshots table is missing', async () => {
    mockQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const req = createMockRequest('GET', '/api/v1/network/decentralization', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.historyAvailable).toBe(false);
    expect(data.data.history).toEqual([]);
  });

  it('returns 500 when the input queries fail', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const req = createMockRequest('GET', '/api/v1/network/decentralization', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });

  it('exposes the sanctions-screening transparency stat (#669)', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // v_stats_nodes
      .mockResolvedValueOnce([]) // peer_snapshots
      .mockResolvedValueOnce([]) // masternode_snapshots
      .mockResolvedValueOnce([]) // history
      .mockResolvedValueOnce([
        { screened_at: '2026-07-27T00:00:00.000Z', addresses_screened: 140, list_entries: 25 },
      ]) // latest screening run
      .mockResolvedValueOnce([{ total: '2', validators: '1' }]); // active flagged counts

    const req = createMockRequest('GET', '/api/v1/network/decentralization', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.sanctionsScreening).toEqual({
      storageReady: true,
      lastScreenedAt: '2026-07-27T00:00:00.000Z',
      addressesScreened: 140,
      listEntries: 25,
      flaggedActiveCount: 2,
      flaggedValidatorCount: 1,
    });
  });

  it('degrades the sanctions-screening stat when migration 200 is missing', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // v_stats_nodes
      .mockResolvedValueOnce([]) // peer_snapshots
      .mockResolvedValueOnce([]) // masternode_snapshots
      .mockResolvedValueOnce([]) // history
      .mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' }); // runs table

    const req = createMockRequest('GET', '/api/v1/network/decentralization', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.sanctionsScreening.storageReady).toBe(false);
    expect(data.data.sanctionsScreening.lastScreenedAt).toBeNull();
    expect(data.data.sanctionsScreening.flaggedActiveCount).toBe(0);
  });
});
