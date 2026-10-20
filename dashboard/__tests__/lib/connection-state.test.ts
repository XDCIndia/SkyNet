import { describe, it, expect } from 'vitest';
import {
  connectionState,
  getConnectionSnapshot,
  publishConnection,
  STALE_AFTER_MS,
} from '@/lib/connection-state';

describe('connectionState', () => {
  const now = 1_000_000;
  it('is live with a recent message', () => {
    expect(connectionState(true, now - 1000, now)).toBe('live');
  });
  it('is stale after 60s or with no message yet', () => {
    expect(connectionState(true, now - STALE_AFTER_MS - 1, now)).toBe('stale');
    expect(connectionState(true, null, now)).toBe('stale');
  });
  it('is reconnecting when closed after an attempt, else offline', () => {
    expect(connectionState(false, now, now, 2)).toBe('reconnecting');
    expect(connectionState(false, null, now, 0)).toBe('offline');
  });
});

describe('connection store', () => {
  it('publishes merges and clears', () => {
    publishConnection({ connected: true });
    publishConnection({ lastMessageAt: 5 });
    expect(getConnectionSnapshot()).toEqual({ connected: true, lastMessageAt: 5, reconnectAttempt: 0 });
    publishConnection(null);
    expect(getConnectionSnapshot()).toBeNull();
  });
});
