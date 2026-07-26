/**
 * Unit tests for the fetch-error message helper in app/v2/network/page.tsx
 * (#400). The page itself is a client component and there is no DOM renderer
 * in this suite, so only the pure helper is exercised here.
 */
import { describe, it, expect } from 'vitest';
import { fetchErrorMessage as networkFetchErrorMessage } from '@/lib/v2-helpers';

const FALLBACK = 'Failed to fetch network data';

describe('v2 network page networkFetchErrorMessage', () => {
  it('uses the Error message when available', () => {
    expect(networkFetchErrorMessage(new Error('fetch failed'), FALLBACK)).toBe('fetch failed');
  });

  it('falls back for Errors with empty messages', () => {
    expect(networkFetchErrorMessage(new Error(), FALLBACK)).toBe(FALLBACK);
  });

  it('falls back for non-Error rejections', () => {
    expect(networkFetchErrorMessage('boom', FALLBACK)).toBe(FALLBACK);
    expect(networkFetchErrorMessage(undefined, FALLBACK)).toBe(FALLBACK);
    expect(networkFetchErrorMessage({ status: 503 }, FALLBACK)).toBe(FALLBACK);
  });
});
