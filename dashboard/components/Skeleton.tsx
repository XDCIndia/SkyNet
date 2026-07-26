'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// Primitive shimmer block
// ---------------------------------------------------------------------------

interface ShimmerProps {
  className?: string;
}

export function Shimmer({ className = '' }: ShimmerProps) {
  // .skeleton (globals.css) provides the shimmer sweep animation (#96).
  return (
    <div
      className={`skeleton ${className}`}
      aria-hidden="true"
    />
  );
}

// ---------------------------------------------------------------------------
// Table skeleton — renders N skeleton rows matching the column count
// ---------------------------------------------------------------------------

interface SkeletonTableRowsProps {
  colSpan: number;
  rows?: number;
}

export function SkeletonTableRows({ colSpan, rows = 4 }: SkeletonTableRowsProps) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <tr key={i} aria-hidden="true">
          {Array.from({ length: colSpan }, (_, j) => (
            <td key={j} className="py-3 px-3">
              <Shimmer className={`h-4 ${j === 0 ? 'w-2/3' : 'w-full'}`} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Full-page skeleton for the main dashboard
// ---------------------------------------------------------------------------

export function DashboardPageSkeleton() {
  return (
    <div className="p-6 space-y-6" aria-label="Loading dashboard…" aria-busy="true">
      {/* Stats row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div
            key={i}
            className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] animate-pulse space-y-3"
          >
            <Shimmer className="h-3 w-1/2" />
            <Shimmer className="h-8 w-3/4" />
            <Shimmer className="h-3 w-1/3" />
          </div>
        ))}
      </div>

      {/* Chart row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {Array.from({ length: 2 }, (_, i) => (
          <div
            key={i}
            className="p-4 rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] animate-pulse space-y-3"
          >
            <Shimmer className="h-5 w-1/3" />
            <Shimmer className="h-48 w-full" />
          </div>
        ))}
      </div>

      {/* Recent incidents list */}
      <div className="rounded-xl border bg-[var(--bg-card)] border-[var(--border-subtle)] p-4 animate-pulse space-y-3">
        <Shimmer className="h-5 w-1/4 mb-4" />
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Shimmer className="h-4 w-4 rounded-full flex-shrink-0" />
            <Shimmer className="h-4 flex-1" />
            <Shimmer className="h-4 w-20 flex-shrink-0" />
          </div>
        ))}
      </div>
    </div>
  );
}
