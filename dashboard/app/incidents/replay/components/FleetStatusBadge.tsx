'use client';

import { Activity } from 'lucide-react';
import { FleetHistoryBucket, bucketStatus, statusColor } from '@/lib/types/fleet-history';

interface FleetStatusBadgeProps {
  bucket: FleetHistoryBucket | null;
}

export function FleetStatusBadge({ bucket }: FleetStatusBadgeProps) {
  if (!bucket) {
    return (
      <div className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-muted)] text-sm font-semibold">
        <Activity className="w-4 h-4" />
        No snapshot
      </div>
    );
  }

  const status = bucketStatus(bucket);
  const color = statusColor(status);
  const label = status === 'healthy' ? 'Healthy' : status === 'degraded' ? 'Degraded' : 'Critical';

  return (
    <div
      className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border text-sm font-bold uppercase tracking-wide"
      style={{
        background: `${color}12`,
        color,
        borderColor: `${color}30`,
        boxShadow: `0 0 16px ${color}15`,
      }}
    >
      <span className="relative flex h-2.5 w-2.5">
        <span
          className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75"
          style={{ background: color }}
        />
        <span className="relative inline-flex rounded-full h-2.5 w-2.5" style={{ background: color }} />
      </span>
      {label}
      <span className="text-[var(--text-secondary)] normal-case ml-1">
        · {bucket.avgHealth}% health
      </span>
    </div>
  );
}
