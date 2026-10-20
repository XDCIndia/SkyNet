import { describe, it, expect } from 'vitest';
import { buildHardwareDistribution, diskBucket, kernelBucket } from '@/lib/fleet-hardware';

describe('bucketing', () => {
  it('buckets kernels by major.minor', () => {
    expect(kernelBucket('5.15.0-91-generic')).toBe('5.15');
    expect(kernelBucket('6.8')).toBe('6.8');
    expect(kernelBucket('weird')).toBe('unknown');
    expect(kernelBucket(null)).toBe('unknown');
  });
  it('buckets disk capacity', () => {
    expect(diskBucket(120)).toBe('< 500 GB');
    expect(diskBucket('750')).toBe('500 GB - 1 TB');
    expect(diskBucket(1500)).toBe('1 - 2 TB');
    expect(diskBucket(5000)).toBe('4 TB+');
    expect(diskBucket(0)).toBe('unknown');
    expect(diskBucket(null)).toBe('unknown');
  });
});

describe('buildHardwareDistribution', () => {
  const row = (o: Partial<Parameters<typeof buildHardwareDistribution>[0][number]> = {}) => ({
    os_type: 'Linux', os_release: 'Ubuntu 22.04', os_arch: 'amd64', kernel_version: '5.15.0-1', disk_total_gb: 1000, is_virtual: null, ...o,
  });

  it('counts per group, ranked, with every node in each group', () => {
    const d = buildHardwareDistribution([
      row({ is_virtual: true }),
      row({ is_virtual: true }),
      row({ is_virtual: false, os_arch: 'arm64', kernel_version: '6.8.0' }),
      row({ os_type: null, os_arch: null, kernel_version: null, disk_total_gb: null }),
    ]);
    expect(d.totalNodes).toBe(4);
    expect(d.os[0]).toEqual({ label: 'Linux Ubuntu 22.04', count: 3 });
    expect(d.arch.map((b) => b.label)).toEqual(['amd64', 'arm64', 'unknown']);
    expect(d.virtualization.find((b) => b.label === 'virtual machine')!.count).toBe(2);
    for (const g of [d.os, d.arch, d.kernel, d.disk, d.virtualization]) {
      expect(g.reduce((s, b) => s + b.count, 0)).toBe(4);
    }
  });

  it('handles an empty fleet', () => {
    expect(buildHardwareDistribution([]).totalNodes).toBe(0);
  });
});
