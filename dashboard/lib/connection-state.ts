/**
 * Live-connection state (#1129). `connectionState` is the pure classifier;
 * the tiny external store lets useWebSocket publish its socket state so the
 * layout header can show it without opening a second socket.
 */

export const STALE_AFTER_MS = 60_000;

export type ConnectionStatus = 'live' | 'stale' | 'reconnecting' | 'offline';

export function connectionState(
  connected: boolean,
  lastMessageAt: number | null,
  now: number,
  reconnectAttempt = 0
): ConnectionStatus {
  if (!connected) return reconnectAttempt > 0 ? 'reconnecting' : 'offline';
  if (lastMessageAt == null || now - lastMessageAt > STALE_AFTER_MS) return 'stale';
  return 'live';
}

export interface ConnectionSnapshot {
  connected: boolean;
  lastMessageAt: number | null;
  reconnectAttempt: number;
}

// null = no live socket mounted on this page (indicator renders nothing).
let snapshot: ConnectionSnapshot | null = null;
const listeners = new Set<() => void>();

export function publishConnection(patch: Partial<ConnectionSnapshot> | null): void {
  snapshot =
    patch === null
      ? null
      : { connected: false, lastMessageAt: null, reconnectAttempt: 0, ...snapshot, ...patch };
  listeners.forEach((l) => l());
}

export function getConnectionSnapshot(): ConnectionSnapshot | null {
  return snapshot;
}

export function subscribeConnection(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
