import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createAuthenticatedRequest } from '@/lib/test-utils';

/**
 * Null-safety at the heartbeat ingestion boundary (plan-nullsafety.md).
 *
 * The route uses `new Pool()` from `pg` directly (not the mocked `@/lib/db`),
 * so we mock `pg` here to (a) run without a real database and (b) capture the
 * exact values written to skynet.node_metrics — proving null string fields are
 * coerced to the non-null shape lib/types.ts promises, rather than persisted null.
 */

// Capture every client.query(text, params) call across the request.
const queryCalls: Array<{ text: string; params: any[] }> = [];

vi.mock('pg', () => {
  const mockClient = {
    query: vi.fn((text: string, params: any[] = []) => {
      queryCalls.push({ text, params });
      return Promise.resolve({ rows: [] });
    }),
    release: vi.fn(),
  };
  class Pool {
    connect() {
      return Promise.resolve(mockClient);
    }
  }
  return { Pool, default: { Pool } };
});

vi.mock('@/lib/websocket', () => ({
  broadcastNewBlock: vi.fn(),
  broadcastNodeStatus: vi.fn(),
}));

// Import AFTER mocks are registered so the route's top-level `new Pool()` is mocked.
const { POST } = await import('@/app/api/v1/nodes/heartbeat/route');

/** Find the INSERT INTO skynet.node_metrics call and return its params. */
function metricsInsertParams() {
  const call = queryCalls.find((c) => /INSERT INTO skynet\.node_metrics/i.test(c.text));
  if (!call) throw new Error('node_metrics insert was not executed');
  return call.params;
}

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('POST /api/v1/nodes/heartbeat — string-field null-safety', () => {
  beforeEach(() => {
    queryCalls.length = 0;
    vi.clearAllMocks();
  });

  it('coerces null/missing string fields to the non-null contract and still returns 200', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: NODE_ID,
        blockHeight: 1000,
        peerCount: 5,
        // The crash-causing inputs: explicit nulls + missing clientType.
        clientVersion: null,
        coinbase: null,
        // clientType omitted entirely
      },
    });

    const res = await POST(req);
    expect(res.status).toBe(200);

    // node_metrics column order (see route): ... client_type=$15, client_version=$16,
    // node_type=$17, coinbase=$18 ...
    const p = metricsInsertParams();
    const clientType = p[14];
    const clientVersion = p[15];
    const coinbase = p[17];

    expect(clientType).toBe('unknown'); // missing → default, never null
    expect(clientVersion).toBe(''); // null → '' (non-null per BlockchainData.clientVersion: string)
    expect(coinbase).toBeNull(); // genuinely optional → stays null

    // Contract: these are exactly the values the UI calls .toLowerCase()/.slice() on.
    expect(() => (clientType as string).toLowerCase()).not.toThrow();
    expect(() => (clientVersion as string).toLowerCase()).not.toThrow();
  });

  it('lowercases clientType and detects client from clientVersion fingerprint', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: NODE_ID,
        clientType: '', // blank → triggers fingerprint detection
        clientVersion: 'Nethermind/v1.2.3', // mixed case
      },
    });

    const res = await POST(req);
    expect(res.status).toBe(200);

    const p = metricsInsertParams();
    expect(p[14]).toBe('nethermind'); // detected from fingerprint, lowercased
    expect(p[15]).toBe('Nethermind/v1.2.3'); // version preserved verbatim (casing matters in UI)
  });

  it('returns 400 when nodeId is missing — before any DB call', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { blockHeight: 1000 },
    });

    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error).toMatch(/nodeId/i);
    expect(queryCalls.length).toBe(0); // validation rejected before touching the database
  });
});
