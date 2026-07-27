'use client';

/**
 * Snapshot Freshness Panel — Issue #728
 *
 * Shows the age and size of the official XDC snapshot downloads (mainnet +
 * Apothem) as recorded by the SnapshotWatchdog background job. Polls
 * /api/v1/snapshots every 60s and degrades gracefully when migration 138 or
 * the first watchdog cycle has not landed yet.
 */

import React, { useEffect, useState } from 'react';
import { Database } from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

interface SnapshotEndpointState {
  endpoint: string;
  url: string;
  reachable: boolean | null;
  status: 'ok' | 'stale' | 'very_stale' | 'unreachable' | 'unknown';
  lastModifiedAt: string | null;
  ageSeconds: number | null;
  sizeBytes: number | null;
  checkedAt: string | null;
  lastError: string | null;
}

interface SnapshotsResponse {
  storageReady: boolean;
  endpoints: SnapshotEndpointState[];
}

const POLL_INTERVAL_MS = 60_000;

function formatAge(ageSeconds: number | null): string {
  if (ageSeconds === null) return '—';
  const hours = Math.floor(ageSeconds / 3600);
  if (hours >= 48) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${Math.floor((ageSeconds % 3600) / 60)}m`;
  return `${Math.floor(ageSeconds / 60)}m`;
}

function formatSize(sizeBytes: number | null): string {
  if (sizeBytes === null) return '—';
  const gib = sizeBytes / 1e9;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  return `${(sizeBytes / 1e6).toFixed(0)} MB`;
}

function statusColor(status: SnapshotEndpointState['status']): string {
  switch (status) {
    case 'ok': return 'var(--success)';
    case 'stale': return 'var(--warning)';
    case 'very_stale':
    case 'unreachable': return 'var(--critical)';
    default: return 'var(--text-muted)';
  }
}

function statusLabel(status: SnapshotEndpointState['status']): string {
  switch (status) {
    case 'ok': return 'fresh';
    case 'stale': return 'stale';
    case 'very_stale': return 'very stale';
    case 'unreachable': return 'unreachable';
    default: return 'no data';
  }
}

export default function SnapshotFreshnessPanel() {
  const [data, setData] = useState<SnapshotsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/snapshots', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.data?.endpoints)) {
          setData(json.data);
        }
      } catch {
        // Supplementary — keep last known state on failure
      }
    };
    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  if (!data) return null;

  return (
    <div className="card-xdc overflow-hidden mb-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Database className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Snapshot Freshness</h3>
        </div>
        <a href="/snapshots" className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          Official XDC snapshot downloads →
        </a>
      </div>

      {!data.storageReady && (
        <p className="text-xs text-[var(--warning)] mb-3">
          Snapshot watchdog storage not initialized yet — apply migration 138 to start collecting data.
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {data.endpoints.map((ep) => {
          const color = statusColor(ep.status);
          return (
            <div
              key={ep.endpoint}
              className="rounded-xl border border-[var(--border-subtle)] p-4"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium text-[var(--text-primary)] capitalize">
                  {ep.endpoint}
                </span>
                <span
                  className="text-xs font-medium px-2 py-0.5 rounded-full"
                  style={{ color, backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)` }}
                >
                  {statusLabel(ep.status)}
                </span>
              </div>

              <div className="flex items-end justify-between mb-2">
                <div>
                  <p className="text-2xl font-medium font-mono-nums" style={{ color }}>
                    {formatAge(ep.ageSeconds)}
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">snapshot age</p>
                </div>
                <div className="text-right">
                  <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
                    {formatSize(ep.sizeBytes)}
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">download size</p>
                </div>
              </div>

              <p className="text-xs text-[var(--text-muted)] break-all">{ep.url}</p>
              {ep.lastError && (
                <p className="text-xs text-[var(--critical)] mt-1">Last error: {ep.lastError}</p>
              )}
              <p className="text-xs text-[var(--text-muted)] mt-1">
                {ep.checkedAt
                  ? `Checked ${new Date(ep.checkedAt).toLocaleTimeString()}`
                  : 'Waiting for first watchdog cycle'}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
