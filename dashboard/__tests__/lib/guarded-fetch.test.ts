import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { guardedFetch, GuardedFetchRefusedError } from '@/lib/guarded-fetch';

// #965: guardedFetch is the shared egress guard for node-/operator-supplied
// URLs — it must refuse private-range and metadata targets BEFORE any
// network call, and must still allow ordinary public hosts through.

const mockFetch = vi.fn();

describe('guardedFetch (#965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = mockFetch;
  });

  afterEach(() => {
    delete process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS;
  });

  it('refuses a private-range target (127.0.0.1) without ever calling fetch', async () => {
    await expect(guardedFetch('http://127.0.0.1:8545/')).rejects.toThrow(GuardedFetchRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a private-range target (RFC1918 10.x) without ever calling fetch', async () => {
    await expect(guardedFetch('http://10.0.0.5:8545/')).rejects.toThrow(GuardedFetchRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata endpoint without ever calling fetch', async () => {
    await expect(
      guardedFetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/')
    ).rejects.toThrow(GuardedFetchRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('carries the refused hostname and a human-readable reason for attribution', async () => {
    try {
      await guardedFetch('http://169.254.169.254/', { context: 'node abc123' });
      expect.unreachable('expected guardedFetch to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GuardedFetchRefusedError);
      const refused = err as GuardedFetchRefusedError;
      expect(refused.hostname).toBe('169.254.169.254');
      expect(refused.reason.length).toBeGreaterThan(0);
      expect(refused.message).toContain('169.254.169.254');
    }
  });

  it('permits a legitimate public host and forwards the request to fetch', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ result: '0x1' }), { status: 200 }));

    const res = await guardedFetch('http://65.21.71.4:8545/', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', id: 1 }),
    });

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = mockFetch.mock.calls[0]!;
    expect(calledUrl).toBe('http://65.21.71.4:8545/');
    expect(calledInit.method).toBe('POST');
  });

  it('always forces redirect: manual on the underlying fetch call, regardless of caller intent', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    await guardedFetch('http://65.21.71.4/', { redirect: 'follow' } as any);
    const [, calledInit] = mockFetch.mock.calls[0]!;
    expect(calledInit.redirect).toBe('manual');
  });

  it('refuses a 3xx response from an otherwise-valid public host instead of returning it', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } }));
    await expect(guardedFetch('http://65.21.71.4/')).rejects.toThrow(GuardedFetchRefusedError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('refuses an invalid URL before touching fetch', async () => {
    await expect(guardedFetch('not a url')).rejects.toThrow(GuardedFetchRefusedError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('honours the REGISTRATION_ALLOW_PRIVATE_HOSTS escape hatch (dev fleets)', async () => {
    process.env.REGISTRATION_ALLOW_PRIVATE_HOSTS = '1';
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    const res = await guardedFetch('http://127.0.0.1:8545/');
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
