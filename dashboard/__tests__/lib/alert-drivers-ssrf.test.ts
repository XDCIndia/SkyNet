/**
 * sendSlackAlert / sendDiscordAlert — SSRF guard (#965).
 *
 * Both take a webhookUrl sourced from skynet.alert_channels.config, which —
 * unlike the generic 'webhook' channel type — is not screened by
 * webhookUrlValidationError() at save time (see the #965 comment atop
 * lib/alert-drivers.ts): only zod's z.string().url() shape check applies.
 * These two now route through guardedFetch(), which is the only SSRF
 * screening in effect for Slack/Discord channels regardless of that
 * write-time gap.
 *
 * These tests exercise the real functions + the real guardedFetch /
 * resolveTimeHostError implementation — only global.fetch is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { sendSlackAlert, sendDiscordAlert } from '@/lib/alert-drivers';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const payload = {
  severity: 'critical' as const,
  title: 'Node offline',
  message: 'No heartbeat received for 5+ minutes',
  nodeName: 'xdc-node-01',
};

describe('sendSlackAlert / sendDiscordAlert — SSRF guard (#965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sendSlackAlert refuses a loopback webhook URL without ever calling fetch', async () => {
    const ok = await sendSlackAlert('http://127.0.0.1:8080/hook', payload);
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sendSlackAlert refuses the cloud metadata address without ever calling fetch', async () => {
    const ok = await sendSlackAlert('http://169.254.169.254/latest/meta-data/', payload);
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sendSlackAlert refuses a private RFC1918 webhook URL without ever calling fetch', async () => {
    const ok = await sendSlackAlert('http://192.168.1.50/hook', payload);
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sendSlackAlert does not let a redirect from an otherwise-valid URL escape the guard', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 302,
      headers: new Headers({ Location: 'http://169.254.169.254/' }),
    });
    const ok = await sendSlackAlert('https://65.21.71.4/hook', payload);
    expect(ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sendSlackAlert still allows a legitimate public webhook URL through', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const ok = await sendSlackAlert('https://65.21.71.4/hook', payload);
    expect(ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sendDiscordAlert refuses a loopback webhook URL without ever calling fetch', async () => {
    const ok = await sendDiscordAlert('http://127.0.0.1:8080/hook', payload);
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sendDiscordAlert refuses the cloud metadata address without ever calling fetch', async () => {
    const ok = await sendDiscordAlert('http://169.254.169.254/latest/meta-data/', payload);
    expect(ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sendDiscordAlert does not let a redirect from an otherwise-valid URL escape the guard', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 302,
      headers: new Headers({ Location: 'http://127.0.0.1/' }),
    });
    const ok = await sendDiscordAlert('https://65.21.71.4/hook', payload);
    expect(ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('sendDiscordAlert still allows a legitimate public webhook URL through', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 204 });
    const ok = await sendDiscordAlert('https://65.21.71.4/hook', payload);
    expect(ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
