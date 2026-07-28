import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GET, POST } from '@/app/api/v1/maintenance/cleanup/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// #445: the cleanup secret must come from the x-cleanup-secret header —
// the legacy ?secret= query param leaked into access logs and browser
// history. No header / wrong header / unset env must all fail closed (401).

const SECRET = 'test_cleanup_secret_445';

describe('/api/v1/maintenance/cleanup auth (#445)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLEANUP_SECRET = SECRET;
    // #818: the route previously ran its own ad-hoc pool + local query()
    // wrapper; it now imports query() from '@/lib/db', which is mocked via
    // mockQuery (see lib/test-utils.ts).
    mockQuery.mockResolvedValue({ rows: [{ count: '0' }], rowCount: 0 });
  });

  afterEach(() => {
    delete process.env.CLEANUP_SECRET;
  });

  it('POST → 401 when CLEANUP_SECRET is not configured (fail closed)', async () => {
    delete process.env.CLEANUP_SECRET;
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v1/maintenance/cleanup', {
        headers: { 'x-cleanup-secret': SECRET },
      })
    );
    expect(res.status).toBe(401);
  });

  it('POST → 401 without any secret', async () => {
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v1/maintenance/cleanup')
    );
    expect(res.status).toBe(401);
  });

  it('POST → 401 with a wrong secret', async () => {
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v1/maintenance/cleanup', {
        headers: { 'x-cleanup-secret': 'wrong_secret__________445' },
      })
    );
    expect(res.status).toBe(401);
  });

  it('POST → 401 when the secret is only passed as a query param (#445)', async () => {
    const res = await POST(
      createMockRequest(
        'POST',
        `http://localhost/api/v1/maintenance/cleanup?secret=${SECRET}`
      )
    );
    expect(res.status).toBe(401);
  });

  it('POST dry_run → 200 with the correct header secret', async () => {
    const res = await POST(
      createMockRequest(
        'POST',
        'http://localhost/api/v1/maintenance/cleanup?dry_run=true',
        { headers: { 'x-cleanup-secret': SECRET } }
      )
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mode).toBe('dry_run');
  });

  it('GET → 401 without the header secret', async () => {
    const res = await GET(
      createMockRequest('GET', 'http://localhost/api/v1/maintenance/cleanup')
    );
    expect(res.status).toBe(401);
  });

  it('GET → 401 when the secret is only passed as a query param (#445)', async () => {
    const res = await GET(
      createMockRequest(
        'GET',
        `http://localhost/api/v1/maintenance/cleanup?secret=${SECRET}`
      )
    );
    expect(res.status).toBe(401);
  });
});
