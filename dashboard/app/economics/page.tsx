'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Coins,
  RefreshCw,
  TrendingUp,
  Flame,
  Pickaxe,
  DollarSign,
} from 'lucide-react';

/**
 * /economics — network fee/revenue economics dashboard (issue #674).
 *
 * Daily fees in XDC and USD, masternode rewards issued vs fees burned, net
 * issuance and the XDC/USD market series — computed by
 * /api/cron/network-economics into skynet.network_economics_daily +
 * skynet.xdc_price_daily (migration 200) and served by /api/v1/economics.
 * The fees chart toggles between daily and per-epoch granularity.
 */

interface EconomicsDay {
  day: string;
  epochStart: number | null;
  epochEnd: number | null;
  blockCount: number;
  txCount: number;
  gasUsed: number;
  avgGasPriceGwei: number | null;
  feesXdc: number | null;
  feesUsd: number | null;
  rewardsXdc: number;
  rewardsUsd: number | null;
  burnedXdc: number;
  burnedUsd: number | null;
  netIssuanceXdc: number;
  priceUsd: number | null;
}

interface EpochEconomics {
  epoch: number;
  checkpointBlock: number;
  blockCount: number;
  txCount: number;
  gasUsed: number;
  feesXdc: number | null;
  rewardsXdc: number;
  burnedXdc: number;
}

interface EconomicsSummary {
  days: number;
  totalFeesXdc: number;
  totalFeesUsd: number | null;
  totalRewardsXdc: number;
  totalRewardsUsd: number | null;
  totalBurnedXdc: number;
  totalBurnedUsd: number | null;
  netIssuanceXdc: number;
  avgDailyFeesXdc: number | null;
  latestPriceUsd: number | null;
}

interface EconomicsResponse {
  success: boolean;
  data?: {
    range: string;
    granularity: string;
    daily: EconomicsDay[];
    epochs?: EpochEconomics[];
    summary: EconomicsSummary;
  };
}

type TimeRange = '7d' | '30d' | '90d';
type FeeGranularity = 'daily' | 'epoch';
type FeeUnit = 'xdc' | 'usd';

const TIME_RANGES: { value: TimeRange; label: string }[] = [
  { value: '7d', label: '7D' },
  { value: '30d', label: '30D' },
  { value: '90d', label: '90D' },
];

function formatXdc(n: number | null | undefined): string {
  if (n == null) return '—';
  return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatUsd(n: number | null | undefined): string {
  if (n == null) return '—';
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

interface SeriesSpec {
  key: string;
  color: string;
  label: string;
  dashed?: boolean;
  values?: (number | null)[];
}

/** Multi-series SVG line chart over an x label array (index-scaled). */
function MultiLineChart({
  labels,
  series,
  height = 220,
}: {
  labels: string[];
  series: SeriesSpec[];
  height?: number;
}) {
  const rows = labels.length;
  if (rows === 0 || series.length === 0) return null;

  const padding = { top: 10, right: 10, bottom: 30, left: 56 };
  const chartWidth = 800;
  const width = chartWidth - padding.left - padding.right;
  const drawHeight = height - padding.top - padding.bottom;

  const allValues = series.flatMap((s) =>
    (s.values ?? []).filter((v): v is number => v != null && Number.isFinite(v))
  );
  if (allValues.length === 0) return null;

  const minY = Math.min(0, ...allValues);
  const maxY = Math.max(...allValues);
  const yRange = maxY - minY || 1;

  const scaleX = (i: number) => padding.left + (i / (rows - 1 || 1)) * width;
  const scaleY = (v: number) => padding.top + drawHeight - ((v - minY) / yRange) * drawHeight;

  const yTicks = 4;
  const tickValues = Array.from({ length: yTicks + 1 }, (_, i) => minY + (yRange * i) / yTicks);

  return (
    <svg
      viewBox={`0 0 ${chartWidth} ${height}`}
      className="w-full h-full"
      preserveAspectRatio="xMidYMid meet"
    >
      {tickValues.map((tick, i) => (
        <line
          key={i}
          x1={padding.left}
          y1={scaleY(tick)}
          x2={padding.left + width}
          y2={scaleY(tick)}
          stroke="var(--border-subtle)"
          strokeWidth="1"
          strokeDasharray="4,4"
        />
      ))}

      {series.map((s) => {
        const values = s.values ?? [];
        const pathD = values
          .map((v, i) => (v == null ? null : `${scaleX(i)},${scaleY(v)}`))
          .reduce<{ d: string; started: boolean }>((acc, point) => {
            if (point == null) return { d: acc.d, started: false };
            return { d: acc.d + `${acc.started ? 'L' : 'M'}${point} `, started: true };
          }, { d: '', started: false }).d;
        return (
          <path
            key={s.key}
            d={pathD}
            fill="none"
            stroke={s.color}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={s.dashed ? '6,4' : undefined}
          />
        );
      })}

      {tickValues.map((tick, i) => (
        <text
          key={i}
          x={padding.left - 8}
          y={scaleY(tick) + 4}
          textAnchor="end"
          fill="var(--text-tertiary)"
          fontSize="10"
        >
          {Math.abs(tick) >= 1000 ? `${(tick / 1000).toFixed(1)}k` : tick.toFixed(2)}
        </text>
      ))}

      {[0, Math.floor(rows / 2), rows - 1].map((i) => (
        <text
          key={i}
          x={scaleX(i)}
          y={height - 5}
          textAnchor="middle"
          fill="var(--text-tertiary)"
          fontSize="10"
        >
          {labels[i]}
        </text>
      ))}

      <line x1={padding.left} y1={padding.top} x2={padding.left} y2={padding.top + drawHeight} stroke="var(--border-subtle)" strokeWidth="1" />
      <line x1={padding.left} y1={padding.top + drawHeight} x2={padding.left + width} y2={padding.top + drawHeight} stroke="var(--border-subtle)" strokeWidth="1" />
    </svg>
  );
}

function ChartCard({
  title,
  icon,
  legend,
  children,
  empty,
}: {
  title: string;
  icon: React.ReactNode;
  legend?: SeriesSpec[];
  children: React.ReactNode;
  empty?: string | null;
}) {
  return (
    <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2">
          {icon}
          <h2 className="text-base font-medium text-[var(--text-primary)]">{title}</h2>
        </div>
        {legend && legend.length > 0 && (
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {legend.map((s) => (
              <li key={s.key} className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <span className="inline-block w-3 h-0.5 rounded-full" style={{ backgroundColor: s.color }} />
                {s.label}
              </li>
            ))}
          </ul>
        )}
      </div>
      {empty ? (
        <div className="h-48 flex items-center justify-center text-sm text-[var(--text-tertiary)] text-center px-4">
          {empty}
        </div>
      ) : (
        <div className="h-56">{children}</div>
      )}
    </div>
  );
}

export default function EconomicsPage() {
  const [range, setRange] = useState<TimeRange>('30d');
  const [feeGranularity, setFeeGranularity] = useState<FeeGranularity>('daily');
  const [feeUnit, setFeeUnit] = useState<FeeUnit>('xdc');
  const [data, setData] = useState<EconomicsResponse['data'] | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/v1/economics?range=${range}&granularity=${feeGranularity}`);
      if (res.ok) {
        const result: EconomicsResponse = await res.json();
        if (result.success && result.data) setData(result.data);
      }
    } catch (err) {
      console.error('Error fetching network economics:', err);
    } finally {
      setLoading(false);
    }
  }, [range, feeGranularity]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const daily = data?.daily ?? [];
  const epochs = data?.epochs ?? [];
  const summary = data?.summary;

  const dayLabel = (day: string) =>
    new Date(`${day.slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });

  // Fees chart: daily rows support XDC and USD; the epoch series is XDC-only
  // (no sub-daily price feed).
  const feesChart = useMemo(() => {
    if (feeGranularity === 'epoch') {
      return {
        labels: epochs.map((e) => `E${e.epoch}`),
        values: epochs.map((e) => e.feesXdc),
        hasData: epochs.some((e) => e.feesXdc != null),
      };
    }
    const key = feeUnit === 'usd' ? 'feesUsd' : 'feesXdc';
    return {
      labels: daily.map((d) => dayLabel(d.day)),
      values: daily.map((d) => d[key]),
      hasData: daily.some((d) => d[key] != null),
    };
  }, [feeGranularity, feeUnit, daily, epochs]);

  const rewardsBurnedChart = useMemo(
    () => ({
      labels: daily.map((d) => dayLabel(d.day)),
      rewards: daily.map((d) => d.rewardsXdc),
      burned: daily.map((d) => d.burnedXdc),
      hasData: daily.some((d) => d.rewardsXdc > 0 || d.burnedXdc > 0),
    }),
    [daily]
  );

  const priceChart = useMemo(
    () => ({
      labels: daily.filter((d) => d.priceUsd != null).map((d) => dayLabel(d.day)),
      values: daily.filter((d) => d.priceUsd != null).map((d) => d.priceUsd),
    }),
    [daily]
  );

  const EMPTY_CRON_HINT =
    'No economics data yet — the /api/cron/network-economics daily ingestion has not run or the chain indexer has not indexed this window.';

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[var(--success)]/20 to-[var(--accent-blue)]/20 flex items-center justify-center border border-[var(--success)]/30">
              <Coins className="w-5 h-5 text-[var(--success)]" />
            </div>
            <div>
              <h1 className="text-base font-medium text-[var(--text-primary)]">Network Economics</h1>
              <p className="text-sm text-[var(--text-tertiary)]">
                Fee revenue, masternode rewards vs burned, and XDC market overlay
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex rounded-xl border border-[var(--border-subtle)] overflow-hidden">
              {TIME_RANGES.map((r) => (
                <button
                  key={r.value}
                  onClick={() => setRange(r.value)}
                  className={`px-4 py-2 text-sm font-medium transition-colors ${
                    range === r.value
                      ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <button
              onClick={fetchData}
              disabled={loading}
              className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-5 h-5 text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Summary cards */}
        {summary && (
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Fees ({range})</p>
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {formatXdc(summary.totalFeesXdc)} <span className="text-xs text-[var(--text-tertiary)]">XDC</span>
              </p>
              <p className="text-xs text-[var(--text-tertiary)]">{formatUsd(summary.totalFeesUsd)}</p>
            </div>
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Rewards Issued</p>
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {formatXdc(summary.totalRewardsXdc)} <span className="text-xs text-[var(--text-tertiary)]">XDC</span>
              </p>
              <p className="text-xs text-[var(--text-tertiary)]">{formatUsd(summary.totalRewardsUsd)}</p>
            </div>
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Fees Burned</p>
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {formatXdc(summary.totalBurnedXdc)} <span className="text-xs text-[var(--text-tertiary)]">XDC</span>
              </p>
              <p className="text-xs text-[var(--text-tertiary)]">{formatUsd(summary.totalBurnedUsd)}</p>
            </div>
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Net Issuance</p>
              <p className={`text-2xl font-medium font-mono-nums ${summary.netIssuanceXdc <= 0 ? 'text-[var(--success)]' : 'text-[var(--text-primary)]'}`}>
                {formatXdc(summary.netIssuanceXdc)} <span className="text-xs text-[var(--text-tertiary)]">XDC</span>
              </p>
              <p className="text-xs text-[var(--text-tertiary)]">rewards − burned</p>
            </div>
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">Avg Daily Fees</p>
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {formatXdc(summary.avgDailyFeesXdc)} <span className="text-xs text-[var(--text-tertiary)]">XDC</span>
              </p>
            </div>
            <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4">
              <p className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider">XDC Price</p>
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {summary.latestPriceUsd != null ? `$${summary.latestPriceUsd.toFixed(4)}` : '—'}
              </p>
              <p className="text-xs text-[var(--text-tertiary)]">CoinGecko daily</p>
            </div>
          </div>
        )}

        {/* Fees chart */}
        <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-5 h-5" style={{ color: 'var(--accent-blue)' }} />
              <h2 className="text-base font-medium text-[var(--text-primary)]">
                Network Fees {feeGranularity === 'epoch' ? 'per Epoch' : 'per Day'}
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex rounded-xl border border-[var(--border-subtle)] overflow-hidden">
                {(['daily', 'epoch'] as const).map((g) => (
                  <button
                    key={g}
                    onClick={() => setFeeGranularity(g)}
                    className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                      feeGranularity === g
                        ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {g === 'daily' ? 'Daily' : 'Per Epoch'}
                  </button>
                ))}
              </div>
              {feeGranularity === 'daily' && (
                <div className="flex rounded-xl border border-[var(--border-subtle)] overflow-hidden">
                  {(['xdc', 'usd'] as const).map((u) => (
                    <button
                      key={u}
                      onClick={() => setFeeUnit(u)}
                      className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                        feeUnit === u
                          ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {u === 'xdc' ? 'XDC' : 'USD'}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {loading ? (
            <div className="h-56 flex items-center justify-center">
              <div className="w-8 h-8 border-2 border-[var(--accent-blue)]/30 border-t-[var(--accent-blue)] rounded-full animate-spin" />
            </div>
          ) : feesChart.hasData ? (
            <div className="h-56">
              <MultiLineChart
                labels={feesChart.labels}
                series={[
                  {
                    key: 'fees',
                    label: feeGranularity === 'epoch' || feeUnit === 'xdc' ? 'Fees (XDC)' : 'Fees (USD)',
                    color: 'var(--accent-blue)',
                    values: feesChart.values,
                  },
                ]}
              />
            </div>
          ) : (
            <div className="h-56 flex items-center justify-center text-sm text-[var(--text-tertiary)] text-center px-4">
              {EMPTY_CRON_HINT}
            </div>
          )}
        </div>

        {/* Rewards vs burned + price */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <ChartCard
            title="Rewards Issued vs Fees Burned (XDC/day)"
            icon={<Pickaxe className="w-5 h-5" style={{ color: 'var(--purple)' }} />}
            legend={[
              { key: 'rewards', label: 'Rewards issued', color: 'var(--purple)' },
              { key: 'burned', label: 'Fees burned', color: 'var(--critical)', dashed: true },
            ]}
            empty={rewardsBurnedChart.hasData ? null : EMPTY_CRON_HINT}
          >
            <MultiLineChart
              labels={rewardsBurnedChart.labels}
              series={[
                { key: 'rewards', label: 'Rewards issued', color: 'var(--purple)', values: rewardsBurnedChart.rewards },
                { key: 'burned', label: 'Fees burned', color: 'var(--critical)', dashed: true, values: rewardsBurnedChart.burned },
              ]}
            />
          </ChartCard>

          <ChartCard
            title="XDC Price (USD/day)"
            icon={<DollarSign className="w-5 h-5" style={{ color: 'var(--success)' }} />}
            empty={priceChart.values.length > 0 ? null : 'No price data yet — the /api/cron/network-economics market ingestion has not run.'}
          >
            <MultiLineChart
              labels={priceChart.labels}
              series={[
                { key: 'price', label: 'XDC/USD', color: 'var(--success)', values: priceChart.values },
              ]}
            />
          </ChartCard>
        </div>

        {/* Burn note */}
        <p className="text-xs text-[var(--text-tertiary)]">
          <Flame className="inline w-3 h-3 mr-1 -mt-0.5" />
          Fees are estimated as gas used × average sampled gas price (no reliably exposed base fee on
          XDC). The burned share is operator-configured via XDC_FEE_BURN_FRACTION.
        </p>
      </div>
    </DashboardLayout>
  );
}
