/**
 * Regression test for #1072: the scorecard's OG/Twitter image tags were
 * resolved against Next's implicit `http://localhost:<port>` fallback in
 * production because the root layout never set `metadata.metadataBase`.
 * lib/app-url.ts is what now supplies that value.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const ORIGINAL = process.env.NEXT_PUBLIC_APP_URL;

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env.NEXT_PUBLIC_APP_URL;
  } else {
    process.env.NEXT_PUBLIC_APP_URL = ORIGINAL;
  }
});

describe('getAppUrl (#1072)', () => {
  it('returns an absolute, non-localhost URL when NEXT_PUBLIC_APP_URL is set (production convention)', async () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://skynet.xdcindia.com';
    const { getAppUrl } = await import('@/lib/app-url');
    const url = getAppUrl();
    expect(url.origin).toBe('https://skynet.xdcindia.com');
    expect(url.hostname).not.toContain('localhost');
  });

  it('falls back to localhost only when NEXT_PUBLIC_APP_URL is unset (local dev)', async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    const { getAppUrl } = await import('@/lib/app-url');
    const url = getAppUrl();
    expect(url.hostname).toBe('localhost');
  });
});
