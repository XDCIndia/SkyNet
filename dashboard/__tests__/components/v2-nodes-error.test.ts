/**
 * Unit tests for the pure helpers in app/v2/nodes/page.tsx (#397 #394).
 * The page is a client component; only the error-message mapping is
 * exercised here (no DOM renderer in this suite).
 */
import { describe, it, expect } from 'vitest';
import { fetchErrorMessage } from '@/lib/v2-helpers';

const FALLBACK = 'Failed to load nodes';

describe('v2 nodes fetchErrorMessage', () => {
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
