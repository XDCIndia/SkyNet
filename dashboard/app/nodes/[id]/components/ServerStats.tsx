'use client';

import { Monitor, Cpu, MemoryStick, HardDrive } from 'lucide-react';
import { useAnimatedNumber } from '@/lib/animations';
import { formatBytes, formatNumber, getUsageColor } from '@/lib/formatters';
import type { NodeStatus } from './types';
import { ICON_CARD } from '@/lib/design-tokens';
import { deriveNodeSource, presentAgentOnlyMetric } from '@/lib/node-source';

interface ServerStatsProps {
  status: NodeStatus;
  /**
   * Refs #852/#837/#814: true iff this node has a skynet.api_keys row
   * (agent-managed). Undefined is treated the same as false — "not known
   * to be managed" renders as a peer, never as a fabricated value. See
   * lib/node-source.ts.
   */
  hasApiKey?: boolean;
}

function CircularGauge({
  value,
  label,
  color,
  size = 80,
  strokeWidth = 6,
  unavailable = false,
  display,
  tooltip,
}: {
  value: number;
  label: string;
  color: string;
  size?: number;
  strokeWidth?: number;
  /** Refs #852/#837/#814: true when this gauge has no real value to show
   *  (peer N/A or managed-but-no-sample) — draws a flat ring + '—' instead
   *  of a fabricated 0%. */
  unavailable?: boolean;
  /** Override text shown in the center (used for '—' when unavailable). */
  display?: string;
  tooltip?: string;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (value / 100) * circumference;

  return (
    <div className="flex flex-col items-center" title={tooltip || undefined}>
      <div className="relative" style={{ width: size, height: size }}>
        <svg width={size} height={size} className="transform -rotate-90">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="rgba(255, 255, 255, 0.06)"
            strokeWidth={strokeWidth}
          />
          {!unavailable && (
            <circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={offset}
              style={{
                transition: 'stroke-dashoffset 0.5s ease-out',
                filter: `drop-shadow(0 0 4px ${color}50)`,
              }}
            />
          )}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-base font-medium font-mono-nums" style={{ color }}>
            {display ?? `${Math.round(value)}%`}
          </span>
        </div>
      </div>
      <span className="section-header mt-2">{label}</span>
    </div>
  );
}

function ResourceBar({
  label,
  used,
  total,
  icon: Icon,
  unavailable = false,
  tooltip,
}: {
  label: string;
  used: number;
  total: number;
  icon: any;
  /** Refs #852/#837/#814 — see CircularGauge's doc. */
  unavailable?: boolean;
  tooltip?: string;
}) {
  const percentage = total > 0 ? (used / total) * 100 : 0;
  const color = unavailable ? 'var(--text-muted)' : getUsageColor(percentage);

  return (
    <div className="space-y-2" title={tooltip || undefined}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon className="w-4 h-4 text-[var(--text-tertiary)]" />
          <span className="text-sm text-[var(--text-secondary)]">{label}</span>
        </div>
        <div className="text-right">
          {unavailable ? (
            <span className="text-sm font-medium text-[var(--text-muted)]">—</span>
          ) : (
            <>
              <span className="text-sm font-medium text-[var(--text-primary)]">{formatBytes(used)}</span>
              <span className="text-xs text-[var(--text-tertiary)] ml-1">/ {formatBytes(total)}</span>
            </>
          )}
        </div>
      </div>
      <div className="w-full h-2 bg-[rgba(255,255,255,0.06)] rounded-full overflow-hidden">
        {!unavailable && (
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{
              width: `${Math.min(100, percentage)}%`,
              backgroundColor: color,
              boxShadow: `0 0 8px ${color}50`,
            }}
          />
        )}
      </div>
    </div>
  );
}

export default function ServerStats({ status, hasApiKey }: ServerStatsProps) {
  // Refs #852/#837/#814: CPU/memory/disk are agent-only host metrics — the
  // ethstats protocol carries none of them. A peer (no api_keys row) always
  // reads as "not applicable"; a managed node with no sample yet reads as
  // "no data" — neither is faked as 0%. See lib/node-source.ts.
  const source = deriveNodeSource(Boolean(hasApiKey));
  const rawCpu = status.system?.cpuPercent ?? null;
  const rawMem = status.system?.memoryPercent ?? null;
  const rawDiskUsedGb = status.system?.diskUsedGb ?? null;
  const rawDiskTotalGb = status.system?.diskTotalGb ?? null;

  const cpuInfo = presentAgentOnlyMetric(source, rawCpu, (v) => `${Math.round(v)}%`);
  const memInfo = presentAgentOnlyMetric(source, rawMem, (v) => `${Math.round(v)}%`);
  // Disk gauge/bars are driven off the GB fields (matches StoragePanel's own
  // "hasRealData" signal) rather than a derived percent, so a managed node
  // that hasn't reported disk size yet is treated as no_data even if some
  // other field happens to be present.
  const diskInfo = presentAgentOnlyMetric(source, rawDiskTotalGb, () => '');

  const cpuUsage = cpuInfo.availability === 'value' ? (rawCpu as number) : 0;
  const memoryPercent = memInfo.availability === 'value' ? (rawMem as number) : 0;
  const diskTotal = diskInfo.availability === 'value' ? (rawDiskTotalGb as number) : 0;
  const diskUsed = diskInfo.availability === 'value' ? (rawDiskUsedGb ?? 0) : 0;
  const diskPercent = diskTotal > 0 ? (diskUsed / diskTotal) * 100 : 0;

  // Memory bar is an approximation of bytes from the percent (there is no
  // real byte total in NodeStatus.system) — same availability as the gauge.
  const memUsed = memoryPercent * 0.1;
  const memTotal = 100 * 0.1;

  const cpuColor = cpuInfo.availability === 'value' ? getUsageColor(cpuUsage) : 'var(--text-muted)';
  const memColor = memInfo.availability === 'value' ? getUsageColor(memoryPercent) : 'var(--text-muted)';
  const diskColor = diskInfo.availability === 'value' ? getUsageColor(diskPercent) : 'var(--text-muted)';

  // Convert GB to bytes for display
  const diskUsedBytes = diskUsed * 1024 * 1024 * 1024;
  const diskTotalBytes = diskTotal * 1024 * 1024 * 1024;

  return (
    <div className="card-xdc">
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[var(--critical)]/20 to-[var(--warning)]/10 flex items-center justify-center">
          <Monitor className={`${ICON_CARD} text-[var(--critical)]`} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Server Resources</h2>
          <div className="text-sm text-[var(--text-tertiary)]">System performance metrics</div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Gauges */}
        <div className="grid grid-cols-3 gap-4">
          <CircularGauge
            value={cpuUsage}
            label="CPU"
            color={cpuColor}
            unavailable={cpuInfo.availability !== 'value'}
            display={cpuInfo.availability !== 'value' ? cpuInfo.display : undefined}
            tooltip={cpuInfo.tooltip}
          />
          <CircularGauge
            value={memoryPercent}
            label="Memory"
            color={memColor}
            unavailable={memInfo.availability !== 'value'}
            display={memInfo.availability !== 'value' ? memInfo.display : undefined}
            tooltip={memInfo.tooltip}
          />
          <CircularGauge
            value={diskPercent}
            label="Disk"
            color={diskColor}
            unavailable={diskInfo.availability !== 'value'}
            display={diskInfo.availability !== 'value' ? diskInfo.display : undefined}
            tooltip={diskInfo.tooltip}
          />
        </div>

        {/* Resource Bars */}
        <div className="space-y-4">
          <ResourceBar
            label="Memory Usage"
            used={memUsed * 1024 * 1024 * 1024}
            total={memTotal * 1024 * 1024 * 1024}
            icon={MemoryStick}
            unavailable={memInfo.availability !== 'value'}
            tooltip={memInfo.tooltip}
          />

          <ResourceBar
            label="Disk Usage"
            used={diskUsedBytes}
            total={diskTotalBytes}
            icon={HardDrive}
            unavailable={diskInfo.availability !== 'value'}
            tooltip={diskInfo.tooltip}
          />
        </div>
      </div>
    </div>
  );
}
