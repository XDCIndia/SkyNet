'use client';

import { useEffect, useMemo, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { useI18n } from '@/components/I18nProvider';
import {
  MIN_CORRELATION_SAMPLES,
  averageByTime,
  correlate,
  normalize,
  type SeriesPoint,
} from '@/lib/correlation';

/**
 * Metric correlation (#1130): overlays 2-4 fleet-wide series from the existing
 * GET /api/v1/analytics endpoint on a shared time axis and shows the pairwise
 * Pearson r. Series are min-max scaled for the overlay only; r uses raw values.
 */

type Range = '24h' | '7d' | '30d' | '90d';
const RANGES: Range[] = ['24h', '7d', '30d', '90d'];

// metric = /api/v1/analytics `metric`; key = value column in its timeseries rows.
const METRICS = [
  { metric: 'peers', key: 'avg_peers', label: 'Peer count', color: 'var(--accent-blue)' },
  { metric: 'latency', key: 'avg_latency', label: 'RPC latency (ms)', color: 'var(--warning)' },
  { metric: 'cpu', key: 'avg_cpu', label: 'CPU %', color: 'var(--success)' },
  { metric: 'memory', key: 'avg_memory', label: 'Memory %', color: 'var(--purple)' },
  { metric: 'disk', key: 'avg_disk', label: 'Disk %', color: 'var(--critical)' },
  { metric: 'uptime', key: 'uptime_pct', label: 'Uptime %', color: 'var(--text-secondary)' },
  { metric: 'blocks', key: 'blocks_synced', label: 'Blocks synced', color: 'var(--text-tertiary)' },
] as const;
type MetricId = (typeof METRICS)[number]['metric'];

const MIN_SERIES = 2;
const MAX_SERIES = 4;
const W = 720;
const H = 260;

type Loaded = Partial<Record<MetricId, SeriesPoint[]>>;

export default function CorrelatePage() {
  const { t } = useI18n();
  const [selected, setSelected] = useState<MetricId[]>(['peers', 'latency']);
  const [range, setRange] = useState<Range>('7d');
  const [data, setData] = useState<Loaded>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all(
      selected.map(async (id) => {
        const def = METRICS.find((m) => m.metric === id)!;
        const res = await fetch(`/api/v1/analytics?metric=${id}&range=${range}`, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`${def.label}: HTTP ${res.status}`);
        const json = await res.json();
        const rows: Array<Record<string, unknown>> = json?.data?.timeseries ?? [];
        return [id, averageByTime(rows.map((row) => ({ time: String(row.time), value: row[def.key] })))] as const;
      })
    )
      .then((entries) => setData(Object.fromEntries(entries) as Loaded))
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [selected, range]);

  const toggle = (id: MetricId) =>
    setSelected((cur) =>
      cur.includes(id) ? (cur.length > MIN_SERIES ? cur.filter((m) => m !== id) : cur) : cur.length < MAX_SERIES ? [...cur, id] : cur
    );

  // Shared time axis = union of every selected series' buckets.
  const axis = useMemo(() => {
    const times = new Set<string>();
    for (const id of selected) for (const p of data[id] ?? []) times.add(p.time);
    return [...times].sort();
  }, [selected, data]);

  const lines = useMemo(() => {
    const index = new Map(axis.map((tm, i) => [tm, i]));
    return selected.map((id) => {
      const def = METRICS.find((m) => m.metric === id)!;
      const pts = data[id] ?? [];
      const scaled = normalize(pts.map((p) => p.value));
      const path = pts
        .map((p, i) => {
          const x = axis.length > 1 ? ((index.get(p.time) ?? 0) / (axis.length - 1)) * W : W / 2;
          return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${(H - (scaled[i] ?? 0) * (H - 8) - 4).toFixed(1)}`;
        })
        .join(' ');
      return { def, path, count: pts.length };
    });
  }, [selected, data, axis]);

  const pairs = useMemo(() => {
    const out: Array<{ a: string; b: string; r: number | null; n: number }> = [];
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        const A = data[selected[i]!];
        const B = data[selected[j]!];
        if (!A || !B) continue;
        out.push({
          a: METRICS.find((m) => m.metric === selected[i])!.label,
          b: METRICS.find((m) => m.metric === selected[j])!.label,
          ...correlate(A, B),
        });
      }
    }
    return out;
  }, [selected, data]);

  const hasData = lines.some((l) => l.count > 0);

  return (
    <DashboardLayout>
      <div className="space-y-5">
        <div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)]">{t('correlate.title')}</h1>
          <p className="text-sm text-[var(--text-tertiary)] mt-1">{t('correlate.subtitle')}</p>
        </div>

        <div className="card-xdc space-y-4">
          <fieldset>
            <legend className="section-header mb-2">
              {t('correlate.series')} ({selected.length}/{MAX_SERIES})
            </legend>
            <div className="flex flex-wrap gap-2">
              {METRICS.map((m) => {
                const on = selected.includes(m.metric);
                return (
                  <button
                    key={m.metric}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggle(m.metric)}
                    className={`px-3 py-1.5 rounded-xl text-sm font-medium border transition-colors ${
                      on
                        ? 'bg-[var(--bg-active)] text-[var(--text-primary)] border-[var(--accent-blue)]'
                        : 'text-[var(--text-secondary)] border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block w-2 h-2 rounded-full mr-2"
                      style={{ background: m.color }}
                    />
                    {m.label}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
            {t('correlate.window')}
            <select
              value={range}
              onChange={(e) => setRange(e.target.value as Range)}
              className="bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl px-2 py-1 text-sm"
            >
              {RANGES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="card-xdc space-y-3">
          {error && (
            <p role="alert" className="text-sm text-[var(--critical)]">
              {error}
            </p>
          )}
          {loading && <p className="text-sm text-[var(--text-tertiary)]">{t('correlate.loading')}</p>}
          {!loading && !error && !hasData && (
            <p className="text-sm text-[var(--text-tertiary)]">{t('correlate.noData')}</p>
          )}
          {hasData && (
            <svg
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={t('correlate.chartLabel')}
              className="w-full h-auto"
            >
              {[0, 0.25, 0.5, 0.75, 1].map((f) => (
                <line
                  key={f}
                  x1={0}
                  x2={W}
                  y1={H - f * (H - 8) - 4}
                  y2={H - f * (H - 8) - 4}
                  stroke="var(--border-subtle)"
                  strokeWidth={1}
                />
              ))}
              {lines.map(({ def, path }) => (
                <path key={def.metric} d={path} fill="none" stroke={def.color} strokeWidth={2} />
              ))}
            </svg>
          )}
          {hasData && axis.length > 0 && (
            <div className="flex justify-between text-xs text-[var(--text-tertiary)]">
              <span>{new Date(axis[0]!).toLocaleString()}</span>
              <span>{new Date(axis[axis.length - 1]!).toLocaleString()}</span>
            </div>
          )}
        </div>

        <div className="card-xdc space-y-2">
          <h2 className="text-base font-medium text-[var(--text-primary)]">{t('correlate.matrix')}</h2>
          <ul className="divide-y divide-[var(--border-subtle)]">
            {pairs.map((p) => {
              const insufficient = p.n < MIN_CORRELATION_SAMPLES;
              return (
                <li key={`${p.a}|${p.b}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span className="text-[var(--text-secondary)]">
                    {p.a} ↔ {p.b}
                  </span>
                  <span className="font-mono-nums text-[var(--text-primary)]">
                    {insufficient || p.r === null ? (
                      <span className="text-[var(--text-tertiary)]">{t('correlate.insufficient')}</span>
                    ) : (
                      <>r = {p.r.toFixed(3)}</>
                    )}
                    <span className="ml-3 text-[var(--text-tertiary)]">{t('correlate.samples', { n: p.n })}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </DashboardLayout>
  );
}
