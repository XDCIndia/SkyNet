import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/heartbeat/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

// #1149: clock offset validation + storage on the heartbeat route.
const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const OFFSET_PARAM_INDEX = 39; // 40th bound parameter of V1_INSERT_BULK_HEARTBEAT_SQL
let txClient: any;

async function send(extra: Record<string, unknown>) {
  const res = await POST(
    createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { nodeId: NODE_ID, blockHeight: 10, peerCount: 3, ...extra },
    })
  );
  const insert = txClient.query.mock.calls.find(([sql]: [string]) => sql.includes('INSERT INTO skynet.node_metrics'));
  return { res, offset: insert?.[1]?.[OFFSET_PARAM_INDEX] as unknown };
}

describe('heartbeat clock_offset_ms (#1149)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([]);
    txClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    mockWithTransaction.mockImplementation(async (fn: any) => fn(txClient));
  });

  it('stores an agent-measured offset', async () => {
    const { res, offset } = await send({ clock_offset_ms: 340 });
    expect(res.status).toBe(200);
    expect(offset).toBe(340);
  });

  it('derives the offset from the node-reported timestamp', async () => {
    const { offset } = await send({ timestamp: new Date(Date.now() + 4200).toISOString() });
    expect(typeof offset).toBe('number');
    expect(Math.abs((offset as number) - 4200)).toBeLessThan(1500);
  });

  it('stores null when nothing is reported', async () => {
    const { res, offset } = await send({});
    expect(res.status).toBe(200);
    expect(offset).toBeNull();
  });

  it.each([['NaN string', 'abc'], ['beyond one day', 90_000_000], ['null', null]])(
    'drops a bad offset (%s) but keeps the heartbeat',
    async (_label, bad) => {
      const { res, offset } = await send({ clock_offset_ms: bad });
      expect(res.status).toBe(200);
      expect(offset).toBeNull();
    }
  );
});
