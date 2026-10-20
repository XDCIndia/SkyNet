import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/heartbeat/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

// #1149: clock offset validation + storage on the heartbeat route.
const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const OFFSET_PARAM_INDEX = 39; // 40th bound parameter of V1_INSERT_BULK_HEARTBEAT_SQL
let txClient: any;

async function send(extra: Record<string, unknown>, nodeId = NODE_ID) {
  const res = await POST(
    createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { nodeId, blockHeight: 10, peerCount: 3, ...extra },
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

  it('a replay burst of old spooled heartbeats stores no offset samples', async () => {
    const id = '660e8400-e29b-41d4-a716-446655440001';
    const offsets: unknown[] = [];
    for (let i = 10; i > 0; i--) {
      txClient.query.mockClear();
      // legacy agent: old timestamps, no replay flag
      offsets.push((await send({ timestamp: new Date(Date.now() - i * 30_000 - 120_000).toISOString() }, id)).offset);
      txClient.query.mockClear();
      // new agent: flagged replay
      offsets.push((await send({ replay: true, sent_at: new Date(Date.now() - i * 30_000).toISOString() }, id)).offset);
    }
    expect(offsets.every((o) => o === null)).toBe(true);
  });

  it('uses sent_at on a live heartbeat and ignores an older timestamp afterwards', async () => {
    const id = '660e8400-e29b-41d4-a716-446655440002';
    const live = await send({ sent_at: new Date(Date.now() + 3000).toISOString() }, id);
    expect(Math.abs((live.offset as number) - 3000)).toBeLessThan(1500);
    const now = Date.now();
    await send({ timestamp: new Date(now).toISOString() }, id);
    txClient.query.mockClear();
    const stale = await send({ timestamp: new Date(now - 20_000).toISOString() }, id);
    expect(stale.offset).toBeNull();
  });
});
