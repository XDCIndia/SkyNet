/**
 * Unit tests for the fetch-error message helper used by app/v2/page.tsx (#379).
 * The helper lives in lib/v2-helpers because Next.js forbids non-page
 * exports from app router page files; the page itself is a client component
 * and there is no DOM renderer in this suite.
 */
import { describe, it, expect } from 'vitest';
import { fetchErrorMessage } from '@/lib/v2-helpers';

const FALLBACK = 'Failed to load fleet status';

describe('v2 dashboard fetchErrorMessage', () => {
  it('surfaces the message of Error instances', () => {
    expect(fetchErrorMessage(new Error('Fleet status request failed (503)'), FALLBACK)).toBe('Fleet status request failed (503)');
  });

  it('handles network TypeErrors', () => {
    expect(fetchErrorMessage(new TypeError('fetch failed'), FALLBACK)).toBe('fetch failed');
  });

  it('falls back for Errors with empty messages', () => {
    expect(fetchErrorMessage(new Error(), FALLBACK)).toBe(FALLBACK);
  });

  it('falls back to a generic message for non-Error values', () => {
    expect(fetchErrorMessage('boom', FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage(undefined, FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage(null, FALLBACK)).toBe(FALLBACK);
    expect(fetchErrorMessage({ status: 500 }, FALLBACK)).toBe(FALLBACK);
  });
});
