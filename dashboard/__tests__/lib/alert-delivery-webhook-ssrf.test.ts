/**
 * sendWebhookAlert — SSRF guard (#965).
 *
 * This is the pre-migration-141 / one-shot fallback used by
 * sendWebhookAlertDurable() when the durable queue table is unavailable.
 * `url` is operator-supplied (alert_channels.config.url), screened once at
 * write time only. Before #965 this had no redirect policy at all (a plain
 * `fetch` follows redirects transparently), so a registered webhook could
 * 302 straight to an internal host with zero DNS-rebinding required.
 *
 * These tests exercise the real sendWebhookAlert + the real guardedFetch /
 * resolveTimeHostError implementation — only global.fetch is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { sendWebhookAlert } from '@/lib/alert-delivery';

const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('sendWebhookAlert — SSRF guard (#965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a loopback URL without ever calling fetch', async () => {
    const ok = await sendWebhookAlert('http://127.0.0.1:9000/hook', { event: 'test' });
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address without ever calling fetch', async () => {
    const ok = await sendWebhookAlert('http://169.254.169.254/latest/meta-data/', { event: 'test' });
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a private RFC1918 URL without ever calling fetch', async () => {
    const ok = await sendWebhookAlert('http://172.16.0.5/hook', { event: 'test' });
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not let a redirect from an otherwise-valid URL escape the guard (no more transparent redirect-follow)', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 302,
      headers: new Headers({ Location: 'http://169.254.169.254/' }),
    });
    const ok = await sendWebhookAlert('https://65.21.71.4/hook', { event: 'test' });
    expect(ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // guardedFetch always forces redirect: 'manual', regardless of caller intent
    expect(mockFetch.mock.calls[0][1].redirect).toBe('manual');
  });

  it('still allows a legitimate public URL through and signs the payload', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const ok = await sendWebhookAlert('https://65.21.71.4/hook', { event: 'test' }, 'sekret');
    expect(ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers['X-SkyNet-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});
