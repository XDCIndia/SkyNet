import { describe, it, expect, vi, beforeEach } from 'vitest';

const buildHealthPayload = vi.fn();
vi.mock('@/lib/health', () => ({ buildHealthPayload: () => buildHealthPayload() }));

import { GET as live } from '@/app/api/v1/live/route';
import { GET as ready } from '@/app/api/v1/ready/route';

const payload = (status: string) => ({
  status,
  components: { database: 'up', ingestor: 'up' },
  chain: { lag_seconds: 3 },
});

describe('/api/v1/live and /api/v1/ready (#1177)', () => {
  beforeEach(() => {
    buildHealthPayload.mockReset();
  });

  it('live returns 200 and never touches health/DB, even when they throw', async () => {
    buildHealthPayload.mockImplementation(async () => { throw new Error('db down'); });
    const res = live();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(buildHealthPayload).not.toHaveBeenCalled();
  });

  it('ready returns 200 when healthy', async () => {
    buildHealthPayload.mockResolvedValue(payload('ok'));
    expect((await ready()).status).toBe(200);
  });

  it.each(['degraded', 'down'])('ready returns 503 when status is %s (stale ingest or DB down)', async (s) => {
    buildHealthPayload.mockResolvedValue(payload(s));
    expect((await ready()).status).toBe(503);
  });

  it('ready returns 503 when the DB mock throws', async () => {
    buildHealthPayload.mockImplementation(async () => { throw new Error('db down'); });
    expect((await ready()).status).toBe(503);
  });
});
