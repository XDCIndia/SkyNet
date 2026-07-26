import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/masternodes/penalties/route';
import { createMockRequest } from '@/lib/test-utils';
import {
  listPenaltyEvents,
  summarizePenaltyEvents,
  syncPenaltiesFromChain,
} from '@/lib/penalty-tracker';

vi.mock('@/lib/penalty-tracker', () => ({
  listPenaltyEvents: vi.fn(),
  summarizePenaltyEvents: vi.fn(),
  syncPenaltiesFromChain: vi.fn(),
}));

const mockList = vi.mocked(listPenaltyEvents);
const mockSummary = vi.mocked(summarizePenaltyEvents);
const mockSync = vi.mocked(syncPenaltiesFromChain);

const MN_A = '0x1111111111111111111111111111111111111111';
const MN_C = '0x3333333333333333333333333333333333333333';

const SYNC_OK = {
  epoch: 12451,
  blockNumber: 11205900,
  penalizedNow: [MN_C],
  newEvents: [],
  persisted: true,
};

const EVENT_ROW = {
  address: MN_C,
  epoch: 12451,
  blockNumber: 11205900,
  eventType: 'penalized' as const,
  detectedAt: '2026-07-26T00:00:00.000Z',
};

function readRequest(url = '/api/v1/masternodes/penalties') {
  return createMockRequest('GET', url, { headers: { 'x-dashboard-read': '1' } });
}

describe('GET /api/v1/masternodes/penalties', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSync.mockResolvedValue(SYNC_OK);
    mockList.mockResolvedValue({ events: [EVENT_ROW], total: 1 });
    mockSummary.mockResolvedValue({
      penalizedLast24h: 3,
      releasedLast24h: 1,
      distinctPenalizedLast24h: 2,
    });
  });

  it('returns recorded events with chain summary', async () => {
    const res = await GET(readRequest());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.events).toHaveLength(1);
    expect(data.data.events[0].address).toBe(MN_C);
    expect(data.data.summary).toEqual({
      penalizedNow: 1,
      penalizedLast24h: 3,
      releasedLast24h: 1,
      distinctPenalizedLast24h: 2,
    });
    expect(data.data.chainAvailable).toBe(true);
    expect(data.data.persisted).toBe(true);
    expect(data.data.pagination.total).toBe(1);
  });

  it('rejects requests presenting an invalid bearer token', async () => {
    const res = await GET(
      createMockRequest('GET', '/api/v1/masternodes/penalties', {
        headers: { Authorization: 'Bearer wrong-key' },
      }),
    );
    expect(res.status).toBe(401);
  });

  it('allows unauthenticated dashboard reads (matches other v1 GET routes)', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/masternodes/penalties'));
    expect(res.status).toBe(200);
  });

  it('validates the type filter', async () => {
    const res = await GET(readRequest('/api/v1/masternodes/penalties?type=slashed'));
    const data = await res.json();
    expect(res.status).toBe(400);
    expect(data.success).toBe(false);
  });

  it('validates the address filter', async () => {
    const res = await GET(readRequest('/api/v1/masternodes/penalties?address=not-an-address!'));
    expect(res.status).toBe(400);
  });

  it('accepts valid filters and forwards them to the store', async () => {
    const res = await GET(
      readRequest(`/api/v1/masternodes/penalties?type=penalized&address=${MN_A}&sinceEpoch=12400&limit=50&page=2`),
    );
    expect(res.status).toBe(200);
    expect(mockList).toHaveBeenCalledWith({
      limit: 50,
      offset: 50,
      address: MN_A,
      eventType: 'penalized',
      sinceEpoch: 12400,
    });
  });

  it('degrades to recorded data when the RPC is unavailable', async () => {
    mockSync.mockRejectedValue(new Error('RPC error: 502'));

    const res = await GET(readRequest());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.chainAvailable).toBe(false);
    expect(data.data.summary.penalizedNow).toBe(0);
    expect(data.data.events).toHaveLength(1);
  });

  it('degrades when migration 105 has not been applied (persisted: false)', async () => {
    mockList.mockResolvedValue(null);
    mockSummary.mockResolvedValue(null);

    const res = await GET(readRequest());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
    expect(data.data.events).toEqual([]);
    expect(data.data.summary.penalizedNow).toBe(1); // chain data still served
  });

  it('marks persistence unavailable when the chain sync could not record', async () => {
    mockSync.mockResolvedValue({ ...SYNC_OK, persisted: false });

    const res = await GET(readRequest());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
  });

  it('skips the chain sync when live=0', async () => {
    const res = await GET(readRequest('/api/v1/masternodes/penalties?live=0'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(mockSync).not.toHaveBeenCalled();
    expect(data.data.chainAvailable).toBe(false);
  });
});
