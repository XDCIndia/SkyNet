import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getAdminToken,
  setAdminToken,
  clearAdminToken,
  fetchWithAdminAuth,
  MissingAdminTokenError,
} from '@/lib/admin-token';

// jsdom isn't loaded by the default vitest env (Node). Provide a minimal
// sessionStorage shim and a global fetch mock so the helper can be exercised.
class MemoryStorage {
  private store = new Map<string, string>();
  getItem(k: string) { return this.store.has(k) ? this.store.get(k)! : null; }
  setItem(k: string, v: string) { this.store.set(k, v); }
  removeItem(k: string) { this.store.delete(k); }
  clear() { this.store.clear(); }
}

const mockFetch = vi.fn();

beforeEach(() => {
  (globalThis as any).window = { sessionStorage: new MemoryStorage() };
  (globalThis as any).fetch = mockFetch;
  mockFetch.mockReset();
});

afterEach(() => {
  delete (globalThis as any).window;
});

describe('admin-token store (#184)', () => {
  it('round-trips a token through set/get/clear', () => {
    expect(getAdminToken()).toBeNull();
    setAdminToken('xdc_test_key');
    expect(getAdminToken()).toBe('xdc_test_key');
    clearAdminToken();
    expect(getAdminToken()).toBeNull();
  });

  it('treats setAdminToken("") as a clear', () => {
    setAdminToken('xdc_test_key');
    setAdminToken('');
    expect(getAdminToken()).toBeNull();
  });
});

describe('fetchWithAdminAuth', () => {
  it('throws MissingAdminTokenError when no token is set', async () => {
    await expect(fetchWithAdminAuth('/api/v1/alerts/channels'))
      .rejects.toBeInstanceOf(MissingAdminTokenError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('injects Authorization: Bearer <token> when a token is set', async () => {
    setAdminToken('xdc_real_key');
    mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));

    await fetchWithAdminAuth('/api/v1/alerts/channels', { method: 'DELETE' });

    expect(mockFetch).toHaveBeenCalledOnce();
    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer xdc_real_key');
    expect(init.method).toBe('DELETE');
  });

  it('preserves other headers passed in init', async () => {
    setAdminToken('xdc_real_key');
    mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));

    await fetchWithAdminAuth('/api/v1/alerts/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 1 }),
    });

    const [, init] = mockFetch.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer xdc_real_key');
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('clears the stored token on 401 so the next call prompts again', async () => {
    setAdminToken('xdc_stale_key');
    mockFetch.mockResolvedValue(new Response('', { status: 401 }));

    const res = await fetchWithAdminAuth('/api/v1/alerts/channels');
    expect(res.status).toBe(401);
    expect(getAdminToken()).toBeNull();
  });

  it('does not clear the token on non-401 error statuses', async () => {
    setAdminToken('xdc_valid_key');
    mockFetch.mockResolvedValue(new Response('', { status: 500 }));

    await fetchWithAdminAuth('/api/v1/alerts/channels');
    expect(getAdminToken()).toBe('xdc_valid_key');
  });
});
