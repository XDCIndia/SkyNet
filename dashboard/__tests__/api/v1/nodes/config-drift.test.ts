import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/config-drift/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// Issue #730 — per-node config drift status + history.

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const NODE_ROW = { id: NODE_ID, name: 'masternode-1' };

const STATUS_ROW = {
  baseline_version: 1,
  role: 'masternode',
  ok: false,
  items: [
    { field: 'chain_config_hash', expected: '0xabc', actual: '0xdef', severity: 'critical' },
  ],
  checked_at: '2026-07-26T12:00:00.000Z',
  updated_at: '2026-07-26T12:00:30.000Z',
};

const HISTORY_ROW = {
  id: '3',
  baseline_version: 1,
  ok: false,
  items: STATUS_ROW.items,
  checked_at: '2026-07-26T12:00:00.000Z',
  recorded_at: '2026-07-26T12:00:30.000Z',
};

function mockQueries({ node = NODE_ROW, status = STATUS_ROW, history = [HISTORY_ROW] }: { node?: any; status?: any; history?: any[] } = {}) {
  mockQuery
    .mockResolvedValueOnce(node)    // node lookup (queryOne)
    .mockResolvedValueOnce(status)  // node_config_drift latest (queryOne)
    .mockResolvedValueOnce(history); // node_config_drift_history rows (queryAll)
}

function getFor(id: string = NODE_ID, query = '') {
  return GET(
    createMockRequest('GET', `/api/v1/nodes/${id}/config-drift${query}`),
    { params: Promise.resolve({ id }) }
  );
}

describe('/api/v1/nodes/[id]/config-drift (#730)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks does not flush queued mockResolvedValueOnce values —
    // tests that return early (404/401) would leak them into the next test.
    mockQuery.mockReset();
  });

  it('returns the latest drift status with the last-checked timestamp', async () => {
    mockQueries();

    const res = await getFor();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(true);
    expect(body.data.available).toBe(true);
    expect(body.data.nodeName).toBe('masternode-1');
    expect(body.data.status.ok).toBe(false);
    expect(body.data.status.baselineVersion).toBe(1);
    expect(body.data.status.items).toHaveLength(1);
    expect(body.data.status.items[0].severity).toBe('critical');
    expect(body.data.status.checkedAt).toBe('2026-07-26T12:00:00.000Z');
  });

  it('returns drift history newest first', async () => {
    mockQueries();

    const res = await getFor();
    const body = await res.json();

    expect(body.data.history).toHaveLength(1);
    expect(body.data.history[0].ok).toBe(false);
    expect(body.data.history[0].items[0].field).toBe('chain_config_hash');
  });

  it('returns null status for a node that never reported drift', async () => {
    mockQueries({ status: null, history: [] });

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.status).toBeNull();
    expect(body.data.history).toEqual([]);
  });

  it('degrades gracefully when migration 181 is not applied', async () => {
    mockQuery
      .mockResolvedValueOnce(NODE_ROW) // node lookup succeeds
      .mockRejectedValueOnce(Object.assign(new Error('relation "skynet.node_config_drift" does not exist'), { code: '42P01' }));

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(false);
    expect(body.data.status).toBeNull();
    expect(body.data.history).toEqual([]);
  });

  it('returns 404 for an unknown node', async () => {
    mockQueries({ node: null });

    const res = await getFor();
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('NODE_NOT_FOUND');
  });

  it('returns 401 when an Authorization header is present but invalid', async () => {
    const res = await GET(
      createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/config-drift`, {
        headers: { Authorization: 'Bearer wrong_key' },
      }),
      { params: Promise.resolve({ id: NODE_ID }) }
    );
    expect(res.status).toBe(401);
  });
});
