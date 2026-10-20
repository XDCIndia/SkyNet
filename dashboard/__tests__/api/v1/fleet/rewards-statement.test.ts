import { describe, it, expect } from 'vitest';
import { GET } from '@/app/api/v1/fleet/rewards/route';
import { createMockRequest } from '@/lib/test-utils';

const MN = '0x1111111111111111111111111111111111111111';
const get = (q: string) =>
  GET(createMockRequest('GET', `/api/v1/fleet/rewards?addresses=${MN}&${q}`, { headers: { 'x-dashboard-read': '1' } }));

describe('GET /api/v1/fleet/rewards — statement params (#1163)', () => {
  it('returns 400 for an invalid tz', async () => {
    expect((await get('tz=Mars/Olympus')).status).toBe(400);
  });
  it('returns 400 for malformed dates, from > to and bad aggregate', async () => {
    expect((await get('from=yesterday')).status).toBe(400);
    expect((await get('from=2026-02-01&to=2026-01-01')).status).toBe(400);
    expect((await get('aggregate=hourly')).status).toBe(400);
  });
});
