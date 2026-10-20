/**
 * Fleet hardware/OS distribution (#1155) — pure bucketing over per-node rows.
 * Missing values land in an explicit 'unknown' bucket (never dropped) so the
 * counts in each group always sum to the number of active nodes.
 */

export interface HardwareRow {
  os_type: string | null;
  os_release: string | null;
  os_arch: string | null;
  kernel_version: string | null;
  disk_total_gb: number | string | null;
  is_virtual: boolean | null;
}

export interface HardwareBucket {
  label: string;
  count: number;
}

export interface FleetHardwareDistribution {
  totalNodes: number;
  os: HardwareBucket[];
  arch: HardwareBucket[];
  kernel: HardwareBucket[];
  disk: HardwareBucket[];
  virtualization: HardwareBucket[];
}

export const UNKNOWN = 'unknown';

/** '5.15.0-91-generic' -> '5.15'; unparseable -> 'unknown'. */
export function kernelBucket(kernel: string | null | undefined): string {
  const m = kernel?.trim().match(/^(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}` : UNKNOWN;
}

/** Disk capacity bucket in GB. */
export function diskBucket(gb: number | string | null | undefined): string {
  const n = gb === null || gb === undefined ? NaN : Number(gb);
  if (!Number.isFinite(n) || n <= 0) return UNKNOWN;
  if (n < 500) return '< 500 GB';
  if (n < 1000) return '500 GB - 1 TB';
  if (n < 2000) return '1 - 2 TB';
  if (n < 4000) return '2 - 4 TB';
  return '4 TB+';
}

function osBucket(type: string | null, release: string | null): string {
  const t = type?.trim();
  if (!t) return UNKNOWN;
  const r = release?.trim();
  return r ? `${t} ${r}` : t;
}

function ranked(counts: Map<string, number>): HardwareBucket[] {
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function buildHardwareDistribution(rows: readonly HardwareRow[]): FleetHardwareDistribution {
  const groups = { os: new Map<string, number>(), arch: new Map<string, number>(), kernel: new Map<string, number>(), disk: new Map<string, number>(), virtualization: new Map<string, number>() };
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of rows) {
    bump(groups.os, osBucket(r.os_type, r.os_release));
    bump(groups.arch, r.os_arch?.trim() || UNKNOWN);
    bump(groups.kernel, kernelBucket(r.kernel_version));
    bump(groups.disk, diskBucket(r.disk_total_gb));
    bump(groups.virtualization, r.is_virtual === null || r.is_virtual === undefined ? UNKNOWN : r.is_virtual ? 'virtual machine' : 'bare metal');
  }
  return {
    totalNodes: rows.length,
    os: ranked(groups.os),
    arch: ranked(groups.arch),
    kernel: ranked(groups.kernel),
    disk: ranked(groups.disk),
    virtualization: ranked(groups.virtualization),
  };
}
