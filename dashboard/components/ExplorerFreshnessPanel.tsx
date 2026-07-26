'use client';

/**
 * Explorer Freshness Panel — Issue #703
 *
 * Shows availability, latency, and indexed-height lag of the public XDC
 * explorers (xdcscan + blocksscan) versus SkyNet's chain tip, as recorded by
 * the ExplorerWatchdog background job, plus a per-explorer lag-over-time
 * chart. Polls /api/v1/explorers every 60s and degrades gracefully when
 * migration 140 or the first watchdog cycle has not landed yet.
 */

import React, { useEffect, useState } from 'react';
import { Compass } from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';
import { LineChart } from '@/components/charts/LineChart';

interface ExplorerState {
  explorer: string;
  url: string;
  reachable: boolean | null;
  status: 'ok' | 'lagging' | 'severely_lagging' | 'unreachable' | 'unknown';
  latencyMs: number | null;
  latestBlock: number | null;
  chainTip: number | null;
  lagBlocks: number | null;
  checkedAt: string | null;
  lastError: string | null;
}

interface ExplorerHistoryPoint {
  explorer: string;
  lagBlocks: number | null;
  checkedAt: string;
}

interface ExplorersResponse {
  storageReady: boolean;
  explorers: ExplorerState[];
  history: ExplorerHistoryPoint[];
}

const POLL_INTERVAL_MS = 60_000;
const MAX_CHART_POINTS = 288; // 24 h at a 5-min probe interval

function formatLag(lagBlocks: number | null): string {
  if (lagBlocks === null) return '—';
  return lagBlocks.toLocaleString();
}

function formatLatency(latencyMs: number | null): string {
  if (latencyMs === null) return '—';
  return latencyMs >= 1000 ? `${(latencyMs / 1000).toFixed(1)}s` : `${latencyMs}ms`;
}

function statusColor(status: ExplorerState['status']): string {
  switch (status) {
    case 'ok': return 'var(--success)';
    case 'lagging': return 'var(--warning)';
    case 'severely_lagging':
    case 'unreachable': return 'var(--critical)';
    default: return 'var(--text-muted)';
  }
}

function statusLabel(status: ExplorerState['status']): string {
  switch (status) {
    case 'ok': return 'in sync';
    case 'lagging': return 'lagging';
    case 'severely_lagging': return 'severely behind';
    case 'unreachable': return 'unreachable';
    default: return 'no data';
  }
}

export default function ExplorerFreshnessPanel() {
  const [data, setData] = useState<ExplorersResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/explorers', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.data?.explorers)) {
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

  const lagSeriesFor = (name: string): number[] =>
    data.history
      .filter((p) => p.explorer === name && p.lagBlocks !== null)
      .map((p) => p.lagBlocks as number)
      .slice(-MAX_CHART_POINTS);

  return (
    <div className="card-xdc overflow-hidden mb-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Compass className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Explorer Freshness</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">Public explorer indexers vs chain tip</span>
      </div>

      {!data.storageReady && (
        <p className="text-xs text-[var(--warning)] mb-3">
          Explorer watchdog storage not initialized yet — apply migration 140 to start collecting data.
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {data.explorers.map((ex) => {
          const color = statusColor(ex.status);
          const lagSeries = lagSeriesFor(ex.explorer);
          return (
            <div
              key={ex.explorer}
              className="rounded-xl border border-[var(--border-subtle)] p-4"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium text-[var(--text-primary)] capitalize">
                  {ex.explorer}
                </span>
                <span
                  className="text-xs font-medium px-2 py-0.5 rounded-full"
                  style={{ color, backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)` }}
                >
                  {statusLabel(ex.status)}
                </span>
              </div>

              <div className="flex items-end justify-between mb-2">
                <div>
                  <p className="text-2xl font-medium font-mono-nums" style={{ color }}>
                    {formatLag(ex.lagBlocks)}
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">blocks behind tip</p>
                </div>
                <div className="text-right">
                  <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
                    {formatLatency(ex.latencyMs)}
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">API latency</p>
                </div>
              </div>

              {ex.latestBlock !== null && (
                <p className="text-xs text-[var(--text-muted)] font-mono-nums mb-2">
                  indexed #{ex.latestBlock.toLocaleString()}
                  {ex.chainTip !== null && ` · tip #${ex.chainTip.toLocaleString()}`}
                </p>
              )}

              {lagSeries.length > 1 ? (
                <LineChart
                  data={lagSeries}
                  color={color}
                  height={96}
                  width={520}
                  showArea
                  unit=" blocks"
                  ariaLabel={`${ex.explorer} lag in blocks over time`}
                />
              ) : (
                <p className="text-xs text-[var(--text-muted)]">Lag chart appears after a few probe cycles.</p>
              )}

              <p className="text-xs text-[var(--text-muted)] break-all mt-2">{ex.url}</p>
              {ex.lastError && (
                <p className="text-xs text-[var(--critical)] mt-1">Last error: {ex.lastError}</p>
              )}
              <p className="text-xs text-[var(--text-muted)] mt-1">
                {ex.checkedAt
                  ? `Checked ${new Date(ex.checkedAt).toLocaleTimeString()}`
                  : 'Waiting for first watchdog cycle'}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
