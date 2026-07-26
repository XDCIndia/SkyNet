/**
 * Unit tests for the pure helpers in app/v2/issues/page.tsx (#399).
 * The page is a client component; only the error-message mapping is
 * exercised here (no DOM renderer in this suite).
 */
import { describe, it, expect } from 'vitest';
import { fetchErrorMessage } from '@/lib/v2-helpers';

const FALLBACK = 'Failed to load issues';

describe('v2 issues fetchErrorMessage', () => {
  it('surfaces the message of Error instances', () => {
    expect(fetchErrorMessage(new Error('Issues request failed (503)'), FALLBACK)).toBe('Issues request failed (503)');
  });

  it('handles network TypeErrors', () => {
    expect(fetchErrorMessage(new TypeError('fetch failed'), FALLBACK)).toBe('fetch failed');
  });

  it('falls back to a generic message for non-Error values', () => {
    expect(fetchErrorMessage('boom', FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage(undefined, FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage(null, FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage({ status: 500 }, FALLBACK)).toBe(FALLBACK);
  });
});
