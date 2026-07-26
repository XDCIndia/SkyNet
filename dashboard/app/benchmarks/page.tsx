'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Activity,
  Clock,
  Gauge,
  Info,
  RefreshCw,
  ShieldCheck,
  Timer,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

// Exponential-backoff constants for the retry loop (matches /network)
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const REFRESH_INTERVAL = 15_000;

interface BenchmarksData {
  network: string;
  chainId: number;
  sampleSize: number;
  realtimeTps: number | null;
  maxObservedTps: number | null;
  theoreticalTps: number | null;
  blockTimeMeanSec: number | null;
  blockTimeP95Sec: number | null;
  finalityLagBlocks: number | null;
  timeToFinalitySec: number | null;
  modelVersion: string;
  computedAt: string;
}

type BenchmarkNetwork = 'mainnet' | 'apothem';

// #104 — `// section_name` labels per the Precision Darkness design system.
function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className="section-label mb-3">{children}</p>;
}

function StatCard({
  label,
  value,
  subValue,
  icon: Icon,
  color = 'var(--accent-blue)',
}: {
  label: string;
  value: string;
  subValue?: string;
  icon: React.ElementType;
  color?: string;
}) {
  return (
    <div className="bg-gradient-to-br from-[var(--bg-card)] to-[var(--bg-deep-alt)] rounded-xl p-5 border border-[var(--border-subtle)] relative overflow-hidden">
      <div className="flex items-center gap-3">
        <div className="p-2.5 rounded-xl" style={{ backgroundColor: `${color}15` }}>
          <Icon className="w-5 h-5" style={{ color }} />
        </div>
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider mb-0.5">{label}</p>
          <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{value}</p>
          {subValue && <p className="text-xs text-[var(--text-muted)] mt-0.5">{subValue}</p>}
        </div>
      </div>
    </div>
  );
}

function fmt(value: number | null, unit: string): string {
  return value == null ? '—' : `${value.toLocaleString()} ${unit}`;
}

/**
 * /benchmarks — public XDC performance benchmarks (issue #647).
 *
 * Renders realtime TPS, max observed TPS, theoretical TPS, block time
 * (mean + p95) and time-to-finality from /api/v1/network/benchmarks, which
 * computes them from the recent ethstats block feed. Public, no auth.
 */
export default function BenchmarksPage() {
  const [network, setNetwork] = useState<BenchmarkNetwork>('mainnet');
  const [data, setData] = useState<BenchmarksData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const backoffRef = useRef(BACKOFF_BASE_MS);

  const fetchBenchmarks = useCallback(async (net: BenchmarkNetwork) => {
    try {
      const res = await fetch(`/api/v1/network/benchmarks?network=${net}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setData(json.data ?? null);
      setError(null);
      backoffRef.current = BACKOFF_BASE_MS;
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load benchmarks');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchBenchmarks(network);
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const tick = async () => {
      await fetchBenchmarks(network);
      if (cancelled) return;
      // Back off while errors persist, normal cadence otherwise
      const delay = backoffRef.current === BACKOFF_BASE_MS ? REFRESH_INTERVAL : backoffRef.current;
      backoffRef.current = Math.min(backoffRef.current * 2, BACKOFF_MAX_MS);
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, REFRESH_INTERVAL);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [network, fetchBenchmarks]);

  return (
    <DashboardLayout>
      <div className="flex items-center justify-between mb-6 flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-2">
            <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />
            Network Benchmarks
          </h1>
          <p className="text-sm text-[var(--text-muted)] mt-1">
            Public XDC performance metrics — TPS, block time and finality from live chain data
          </p>
        </div>
        <div className="flex items-center gap-2">
          {(['mainnet', 'apothem'] as const).map((net) => (
            <button
              key={net}
              onClick={() => setNetwork(net)}
              className={`px-3 py-1.5 rounded-xl text-sm capitalize transition-colors ${
                network === net
                  ? 'bg-[var(--accent-blue)] text-white'
                  : 'bg-[var(--bg-card)] text-[var(--text-secondary)] border border-[var(--border-subtle)] hover:text-[var(--text-primary)]'
              }`}
            >
              {net}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="card-xdc mb-6 border-l-4 border-l-[var(--error)]">
          <p className="text-sm text-[var(--error)]">
            Failed to load benchmarks: {error}. Retrying automatically.
          </p>
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-6">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="h-24 bg-[var(--bg-hover)] rounded-xl animate-pulse"></div>
          ))}
        </div>
      ) : (
        <>
          <SectionLabel>throughput</SectionLabel>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
            <StatCard
              label="Realtime TPS"
              value={fmt(data?.realtimeTps ?? null, 'tx/s')}
              subValue={data ? `last ${data.sampleSize} blocks` : undefined}
              icon={Zap}
              color="var(--accent-blue)"
            />
            <StatCard
              label="Max Observed TPS"
              value={fmt(data?.maxObservedTps ?? null, 'tx/s')}
              subValue="peak single-interval rate"
              icon={TrendingUp}
              color="var(--success)"
            />
            <StatCard
              label="Theoretical TPS"
              value={fmt(data?.theoreticalTps ?? null, 'tx/s')}
              subValue="gas limit ÷ 21,000 gas ÷ mean block time"
              icon={Gauge}
              color="var(--accent-purple, #a78bfa)"
            />
          </div>

          <SectionLabel>latency &amp; finality</SectionLabel>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
            <StatCard
              label="Block Time (mean)"
              value={fmt(data?.blockTimeMeanSec ?? null, 's')}
              subValue="target: 2s"
              icon={Clock}
              color="var(--accent-blue)"
            />
            <StatCard
              label="Block Time (p95)"
              value={fmt(data?.blockTimeP95Sec ?? null, 's')}
              subValue="95th percentile of block gaps"
              icon={Timer}
              color="var(--warning)"
            />
            <StatCard
              label="Time to Finality"
              value={fmt(data?.timeToFinalitySec ?? null, 's')}
              subValue={
                data?.finalityLagBlocks != null
                  ? `${data.finalityLagBlocks} blocks behind best`
                  : 'XDPoS quorum-certificate finality'
              }
              icon={ShieldCheck}
              color="var(--success)"
            />
          </div>

          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-2">
              <Info className={`${ICON_CARD} text-[var(--text-muted)]`} />
              <h3 className="text-sm font-medium text-[var(--text-primary)]">Methodology</h3>
            </div>
            <p className="text-xs text-[var(--text-muted)] leading-relaxed">
              Computed from the last {data?.sampleSize ?? 0} blocks of the ethstats block feed on{' '}
              {data?.network ?? network} (chain id {data?.chainId ?? '—'}). Realtime TPS is the total
              transaction count divided by the sample window span; theoretical TPS assumes every
              block is packed with minimal 21,000-gas transfers at the mean block time.
              Time-to-finality is the fleet&apos;s best-to-committed block lag multiplied by the
              mean block time.
              {data?.computedAt && (
                <>
                  {' '}
                  Computed at {new Date(data.computedAt).toLocaleTimeString()} — refreshes every{' '}
                  {REFRESH_INTERVAL / 1000}s.
                </>
              )}
            </p>
          </div>
        </>
      )}

      <div className="mt-4 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
        <RefreshCw className="w-3 h-3" />
        Auto-refreshing every {REFRESH_INTERVAL / 1000} seconds
      </div>
    </DashboardLayout>
  );
}
