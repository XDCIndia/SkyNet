/**
 * Tests for issue #690 — public /api/v1/health beacon.
 *
 * Verifies the extended payload: chain.last_block_ingested / lag_seconds and
 * per-component up/down, on top of the pre-existing checks. No auth is
 * required on this endpoint (load balancers + the dead man's switch hit it
 * anonymously), so these tests call GET without credentials.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/health/route';
import { mockQuery } from '@/lib/test-utils';
import { SELF_METRIC } from '@/lib/self-monitor';

/** Route the shared mock by SQL shape, like the DB would. */
function mockHealthyDb() {
  const now = new Date().toISOString();
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.nodes')) {
      return { rows: [{ node_count: '3' }] };
    }
    if (sql.includes('MAX(collected_at) AS last_heartbeat')) {
      return { rows: [{ last_heartbeat: now }] };
    }
    if (sql.includes('skynet.self_metrics')) {
      return {
        rows: [
          { metric: SELF_METRIC.COLLECTOR_LAST_CYCLE, value: 1000, detail: {}, updated_at: now },
        ],
      };
    }
    if (sql.includes('MAX(block_height)')) {
      return { rows: [{ last_block: '89234567', last_ingest: now }] };
    }
    return { rows: [] };
  });
}

describe('GET /api/v1/health beacon (#690)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns chain freshness and component up/down without auth', async () => {
    mockHealthyDb();

    const res = await GET();
    const data = await res.json();

    // The WS port check (default 3006) has no listener in tests → the
    // beacon reports degraded overall; chain/components are what #690 adds.
    expect([200, 503]).toContain(res.status);
    expect(data.chain.last_block_ingested).toBe(89234567);
    expect(typeof data.chain.lag_seconds).toBe('number');
    expect(data.chain.lag_seconds).toBeLessThan(60);
    expect(data.chain.last_ingest_at).toBeDefined();
    expect(data.components.database).toBe('up');
    expect(data.components.ingestor).toBe('up');
    expect(data.components.collector).toBe('up');
    expect(['up', 'degraded']).toContain(data.components.websocket);
    expect(data.version).toBeDefined();
    expect(typeof data.uptime).toBe('number');
  });

  it('reports down with null chain data when the DB is unreachable', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));

    const res = await GET();
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.status).toBe('down');
    expect(data.components.database).toBe('down');
    // Ingestor/collector degrade to unknown — the beacon itself must keep
    // answering so external probes can tell "dark" apart from "down".
    expect(data.chain).toEqual({
      last_block_ingested: null,
      last_ingest_at: null,
      lag_seconds: null,
    });
    expect(data.components.ingestor).toBe('unknown');
    expect(data.components.collector).toBe('unknown');
  });

  it('flags a stalled ingest pipeline as degraded', async () => {
    const stale = new Date(Date.now() - 600_000).toISOString();
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.nodes')) return { rows: [{ node_count: '3' }] };
      if (sql.includes('MAX(collected_at) AS last_heartbeat')) return { rows: [{ last_heartbeat: stale }] };
      if (sql.includes('skynet.self_metrics')) return { rows: [] };
      if (sql.includes('MAX(block_height)')) return { rows: [{ last_block: '100', last_ingest: stale }] };
      return { rows: [] };
    });

    const res = await GET();
    const data = await res.json();

    expect(res.status).toBe(503);
    expect(data.status).toBe('degraded');
    expect(data.components.ingestor).toBe('down');
    expect(data.chain.lag_seconds).toBeGreaterThanOrEqual(590);
  });
});
