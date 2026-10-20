'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  connectionState,
  getConnectionSnapshot,
  subscribeConnection,
  type ConnectionStatus,
} from '@/lib/connection-state';

const LABEL: Record<ConnectionStatus, string> = {
  live: 'Live',
  stale: 'Stale data',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};
const COLOR: Record<ConnectionStatus, string> = {
  live: 'text-[var(--success)]',
  stale: 'text-[var(--warning)]',
  reconnecting: 'text-[var(--warning)]',
  offline: 'text-[var(--critical)]',
};

/**
 * Global live-feed indicator (#1129). Renders only on pages that mounted
 * useWebSocket; the 5s tick re-evaluates staleness between messages.
 */
export default function ConnectionIndicator() {
  const snap = useSyncExternalStore(subscribeConnection, getConnectionSnapshot, () => null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  if (!snap) return null;
  const status = connectionState(snap.connected, snap.lastMessageAt, now, snap.reconnectAttempt);
  const label =
    status === 'reconnecting' ? `${LABEL[status]} (attempt ${snap.reconnectAttempt})` : LABEL[status];
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="connection-indicator"
      className={`inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1 text-xs font-medium ${COLOR[status]}`}
    >
      <span
        aria-hidden="true"
        className={`status-dot ${status === 'live' ? 'active' : status === 'offline' ? 'inactive' : 'syncing'}`}
      />
      {label}
    </div>
  );
}
