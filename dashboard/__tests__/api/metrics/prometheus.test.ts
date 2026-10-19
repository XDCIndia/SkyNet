import { describe, it, expect } from 'vitest';
import { GET } from '@/app/api/metrics/prometheus/route';
import { createMockRequest } from '@/lib/test-utils';

describe('GET /api/metrics/prometheus (#1099)', () => {
  it('308-redirects to /api/v1/metrics, preserving the query string', async () => {
    const res = await GET(createMockRequest('GET', 'http://localhost/api/metrics/prometheus?x=1') as any);
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('http://localhost/api/v1/metrics?x=1');
  });
});
