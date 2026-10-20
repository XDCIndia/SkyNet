'use client';

import { useEffect, useState } from 'react';
import type { FleetHardwareDistribution, HardwareBucket } from '@/lib/fleet-hardware';

const GROUPS: Array<{ key: keyof Omit<FleetHardwareDistribution, 'totalNodes'>; title: string }> = [
  { key: 'os', title: 'Operating system' },
  { key: 'kernel', title: 'Kernel' },
  { key: 'arch', title: 'Architecture' },
  { key: 'disk', title: 'Disk capacity' },
  { key: 'virtualization', title: 'VM vs bare metal' },
];

function RankedBars({ title, buckets, total }: { title: string; buckets: HardwareBucket[]; total: number }) {
  return (
    <div>
      <h3 className="mb-2 text-xs font-medium text-[var(--text-secondary)]">{title}</h3>
      <ul className="space-y-1.5">
        {buckets.map((b) => {
          const pct = total > 0 ? (b.count / total) * 100 : 0;
          return (
            <li key={b.label} className="text-xs">
              <div className="flex justify-between text-[var(--text-primary)]">
                <span>{b.label}</span>
                <span className="font-mono">{b.count}</span>
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-[var(--border-subtle)]"
                role="img"
                aria-label={`${b.label}: ${b.count} of ${total} nodes`}
              >
                <div className="h-full bg-[var(--accent-blue)]" style={{ width: `${pct}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Fleet hardware/OS distribution as ranked bars (#1155). */
export default function HardwareDistributionPanel() {
  const [data, setData] = useState<FleetHardwareDistribution | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/v1/fleet/hardware', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!cancelled && j?.data) setData(j.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!data || data.totalNodes === 0) return null;

  return (
    <section className="card-xdc" aria-label="Fleet hardware distribution">
      <h2 className="mb-4 text-sm font-medium text-[var(--text-primary)]">
        Hardware and OS distribution ({data.totalNodes} nodes)
      </h2>
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {GROUPS.map((g) => (
          <RankedBars key={g.key} title={g.title} buckets={data[g.key]} total={data.totalNodes} />
        ))}
      </div>
    </section>
  );
}
