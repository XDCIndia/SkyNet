/**
 * #1170 #1179 #1180 #1181 #1182 #1184 — host_health parsing, heartbeat
 * ingestion, route and migration contract.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';
import { parseHostHealth } from '@/lib/host-health';
import { normalizeHeartbeatBody } from '@/lib/heartbeat-normalize';
import { insertHostHealth, HOST_HEALTH_INSERT_SQL } from '@/lib/db/queries/host-health';
import { POST } from '@/app/api/v1/nodes/heartbeat/route';
import { GET } from '@/app/api/v1/nodes/[id]/host-health/route';
import { createAuthenticatedRequest, createMockRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

const NODE = '550e8400-e29b-41d4-a716-446655440000';

describe('parseHostHealth', () => {
  it('returns null for absent, non-object or empty input', () => {
    expect(parseHostHealth(undefined)).toBeNull();
    expect(parseHostHealth('x')).toBeNull();
    expect(parseHostHealth([])).toBeNull();
    expect(parseHostHealth({})).toBeNull();
  });

  it('clamps percentages and temperatures and keeps measured zeros', () => {
    const out = parseHostHealth({
      saturation: { io_util_pct: 250, psi_memory_some_pct: 0, swap_used_pct: -5 },
      hardware: { temp_max_c: 900, nvme_percentage_used: 101 },
    })!;
    expect(out.saturation).toEqual({ io_util_pct: 100, psi_memory_some_pct: 0, swap_used_pct: 0 });
    expect(out.hardware).toEqual({ temp_max_c: 150, nvme_percentage_used: 100 });
  });

  it('drops a malformed field without rejecting the rest of the block', () => {
    const out = parseHostHealth({
      saturation: { load1: 'high', load5: 1.5 },
      client_unit: { active_state: 'failed', n_restarts: 'many' },
      filesystem: 'broken',
    })!;
    expect(out.saturation).toEqual({ load5: 1.5 });
    expect(out.client_unit).toEqual({ active_state: 'failed' });
    expect(out.filesystem).toBeUndefined();
  });

  it('bounds string lengths', () => {
    const out = parseHostHealth({ filesystem: { fs_device: 'x'.repeat(500), fs_readonly: true } })!;
    expect(out.filesystem).toEqual({ fs_readonly: true });
  });
});

describe('normalizeHeartbeatBody host_health', () => {
  it('renames host_health to hostHealth and leaves the inner shape alone', () => {
    const hh = { saturation: { load1: 1 } };
    const out = normalizeHeartbeatBody({ node_id: NODE, host_health: hh }) as any;
    expect(out.hostHealth).toBe(hh);
  });
});

describe('insertHostHealth', () => {
  it('writes one rate-limited row and reports whether it inserted', async () => {
    const q = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    expect(await insertHostHealth(q, NODE, { boot_time: 1700000000, planned_maintenance: true, hardware: { temp_max_c: 50 } })).toBe(true);
    const [sql, params] = q.mock.calls[0]!;
    expect(sql).toBe(HOST_HEALTH_INSERT_SQL);
    expect(params[0]).toBe(NODE);
    expect(params[1]).toBe(1700000000);
    expect(params[2]).toBe(true);
    expect(JSON.parse(params[3])).toEqual({ boot_time: 1700000000, planned_maintenance: true, hardware: { temp_max_c: 50 } });
    q.mockResolvedValue({ rows: [], rowCount: 0 });
    expect(await insertHostHealth(q, NODE, { load: 1 } as any)).toBe(false);
  });
});

describe('POST /api/v1/nodes/heartbeat host_health ingestion', () => {
  let txClient: any;
  beforeEach(() => {
    vi.clearAllMocks();
    txClient = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) };
    mockWithTransaction.mockImplementation(async (fn: any) => fn(txClient));
    mockQuery.mockResolvedValue([]);
  });

  const hostHealthWrites = () => txClient.query.mock.calls.filter((c: any[]) => String(c[0]).includes('skynet.node_host_health'));

  it('stores the Go agent host_health block', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { node_id: NODE, cpu_pct: 5, host_health: { boot_time: 1700000000, saturation: { io_util_pct: 12.5 } } },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const writes = hostHealthWrites();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1][3]).saturation.io_util_pct).toBe(12.5);
  });

  it('old agents without host_health write nothing and still succeed', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', { body: { node_id: NODE, cpu_pct: 5 } });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(hostHealthWrites()).toHaveLength(0);
  });

  it('a garbage host_health value cannot fail the heartbeat', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { node_id: NODE, host_health: 'nonsense' },
    });
    expect((await POST(req)).status).toBe(200);
    expect(hostHealthWrites()).toHaveLength(0);
  });

  it('a missing table (migration 265 not applied) rolls back to the savepoint and succeeds', async () => {
    txClient.query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('INSERT INTO skynet.node_host_health')) throw new Error('relation "skynet.node_host_health" does not exist');
      return { rows: [], rowCount: 0 };
    });
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { node_id: NODE, host_health: { load: 1, saturation: { load1: 1 } } },
    });
    expect((await POST(req)).status).toBe(200);
    expect(txClient.query.mock.calls.some((c: any[]) => c[0] === 'ROLLBACK TO SAVEPOINT sp_host_health')).toBe(true);
  });
});

describe('GET /api/v1/nodes/[id]/host-health', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });
  const params = (id: string) => ({ params: Promise.resolve({ id }) }) as any;

  it('rejects a non-UUID id', async () => {
    const res = await GET(createMockRequest('GET', 'http://localhost/api/v1/nodes/x/host-health'), params('x'));
    expect(res.status).toBe(400);
  });

  it('returns latest and series', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ collected_at: '2026-10-20T00:00:00Z', boot_time: null, planned_maintenance: false, data: { saturation: { load1: 2 } } }] })
      .mockResolvedValueOnce({ rows: [{ collected_at: '2026-10-20T00:00:00Z', data: { saturation: { load1: 2 } } }] });
    const res = await GET(createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE}/host-health`), params(NODE));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.latest.saturation.load1).toBe(2);
    expect(body.data.series).toHaveLength(1);
  });

  it('returns latest null when the table does not exist yet', async () => {
    mockQuery.mockRejectedValue(new Error('relation "skynet.node_host_health" does not exist'));
    const res = await GET(createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE}/host-health`), params(NODE));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.latest).toBeNull();
  });
});

describe('migration 265', () => {
  const dir = path.resolve(__dirname, '../../migrations');
  it('is idempotent and reversible', () => {
    const up = readFileSync(path.join(dir, '265_node_host_health.up.sql'), 'utf8');
    const down = readFileSync(path.join(dir, '265_node_host_health.down.sql'), 'utf8');
    expect(up).toContain('CREATE TABLE IF NOT EXISTS skynet.node_host_health');
    expect(up).toContain('CREATE INDEX IF NOT EXISTS idx_node_host_health_node_time');
    expect(down).toContain('DROP TABLE IF EXISTS skynet.node_host_health');
  });
});
