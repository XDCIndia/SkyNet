'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { PieChart, AlertTriangle, ShieldCheck } from 'lucide-react';

interface DistributionEntry {
  clientType: string;
  nodeCount: number;
  sharePct: number;
  versions: { version: string; nodeCount: number }[];
}

interface DiversityData {
  network: string;
  totalVerifiedNodes: number;
  distribution: DistributionEntry[];
  concentration: {
    limitPct: number;
    dominantClient: string | null;
    dominantSharePct: number | null;
    exceeded: boolean;
  };
  trend: { date: string; clientType: string; share: number }[];
  generatedAt: string;
}

const CLIENT_COLORS: Record<string, string> = {
  geth: 'var(--accent-blue)',
  xdc: 'var(--accent-blue)',
  erigon: 'var(--purple)',
  nethermind: 'var(--warning)',
  reth: 'var(--success)',
  besu: 'var(--cyan)',
  unknown: 'var(--text-muted)',
};

function colorFor(clientType: string): string {
  return CLIENT_COLORS[clientType.toLowerCase()] ?? 'var(--cyan)';
}

export default function DiversityPage() {
  const searchParams = useSearchParams();
  const embed = searchParams.get('embed') === '1';
  const [data, setData] = useState<DiversityData | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch('/api/v1/network/client-diversity?days=90');
        if (!cancelled) {
          if (res.ok) setData(await res.json());
          else setError(true);
        }
      } catch {
        if (!cancelled) setError(true);
      }
    }

    load();
    const interval = setInterval(load, 5 * 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (error) {
    return <div className="p-8 text-center text-[var(--text-muted)]">Failed to load client diversity data.</div>;
  }
  if (!data) {
    return <div className="p-8 text-center text-[var(--text-muted)]">Loading client diversity…</div>;
  }

  const { concentration } = data;

  return (
    <div className={embed ? 'p-4' : 'min-h-screen bg-[var(--bg-primary)] p-6 md:p-10'}>
      <div className={embed ? '' : 'max-w-4xl mx-auto space-y-8'}>
        {/* Header */}
        {!embed && (
          <div className="text-center">
            <h1 className="text-3xl font-bold text-[var(--text-primary)]">XDC Client Diversity</h1>
            <p className="text-[var(--text-muted)] mt-2">
              Client distribution across {data.totalVerifiedNodes} verified nodes on {data.network}
            </p>
          </div>
        )}

        {/* Concentration banner */}
        {concentration.dominantClient && (
          <div className={`flex items-center gap-3 px-5 py-4 rounded-xl border ${
            concentration.exceeded
              ? 'bg-[var(--critical)]/10 border-[var(--critical)]/30 text-[var(--critical)]'
              : 'bg-[var(--success)]/10 border-[var(--success)]/30 text-[var(--success)]'
          }`}>
            {concentration.exceeded
              ? <AlertTriangle className="w-5 h-5 shrink-0" />
              : <ShieldCheck className="w-5 h-5 shrink-0" />}
            <div className="text-sm font-medium">
              {concentration.exceeded
                ? `${concentration.dominantClient} runs ${concentration.dominantSharePct}% of verified nodes — above the ${concentration.limitPct}% supermajority threshold. A bug in this client could halt the network.`
                : `No client exceeds the ${concentration.limitPct}% supermajority threshold.`}
            </div>
          </div>
        )}

        {/* Distribution bars */}
        <div className="card-xdc">
          <div className="flex items-center gap-3 mb-5">
            <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
              <PieChart className="w-5 h-5 text-[var(--accent-blue)]" />
            </div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">Client Distribution</h2>
          </div>

          {/* Stacked bar */}
          <div className="flex h-6 rounded-lg overflow-hidden mb-6 border border-white/10">
            {data.distribution.map((d) => (
              <div
                key={d.clientType}
                style={{ width: `${d.sharePct}%`, backgroundColor: colorFor(d.clientType) }}
                title={`${d.clientType}: ${d.sharePct}%`}
              />
            ))}
          </div>

          <div className="space-y-3">
            {data.distribution.map((d) => (
              <div key={d.clientType} className="flex items-center gap-4">
                <span
                  className="w-3 h-3 rounded-sm shrink-0"
                  style={{ backgroundColor: colorFor(d.clientType) }}
                />
                <span className="w-28 font-medium capitalize">{d.clientType}</span>
                <div className="flex-1 h-3 rounded bg-white/5 overflow-hidden">
                  <div
                    className="h-full rounded"
                    style={{ width: `${d.sharePct}%`, backgroundColor: colorFor(d.clientType) }}
                  />
                </div>
                <span className="w-16 text-right font-mono font-semibold">{d.sharePct}%</span>
                <span className="w-20 text-right text-sm text-[var(--text-muted)]">
                  {d.nodeCount} node{d.nodeCount !== 1 ? 's' : ''}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Version breakdown */}
        <div className="card-xdc">
          <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-5">Versions</h2>
          <div className="space-y-4">
            {data.distribution.map((d) => (
              <div key={d.clientType}>
                <div className="text-sm font-medium capitalize mb-2">{d.clientType}</div>
                <div className="space-y-1.5">
                  {d.versions.map((v) => (
                    <div key={v.version} className="flex items-center gap-3 text-sm">
                      <span className="font-mono text-xs text-[var(--text-muted)] flex-1 truncate">{v.version}</span>
                      <span className="text-[var(--text-secondary)]">{v.nodeCount} node{v.nodeCount !== 1 ? 's' : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 90-day trend */}
        {data.trend.length > 0 && (
          <div className="card-xdc">
            <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-5">Share Trend (90d)</h2>
            <div className="space-y-3">
              {data.distribution.map((d) => {
                const points = data.trend.filter((t) => t.clientType === d.clientType);
                if (points.length < 2) return null;
                const first = points[0]!.share * 100;
                const last = points[points.length - 1]!.share * 100;
                const delta = last - first;
                return (
                  <div key={d.clientType} className="flex items-center gap-4 text-sm">
                    <span
                      className="w-3 h-3 rounded-sm shrink-0"
                      style={{ backgroundColor: colorFor(d.clientType) }}
                    />
                    <span className="w-28 font-medium capitalize">{d.clientType}</span>
                    <span className="font-mono">{first.toFixed(1)}% → {last.toFixed(1)}%</span>
                    <span className={`font-mono font-semibold ${
                      delta > 0 ? 'text-[var(--success)]' : delta < 0 ? 'text-[var(--critical)]' : 'text-[var(--text-muted)]'
                    }`}>
                      {delta > 0 ? '+' : ''}{delta.toFixed(1)} pts
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="text-center text-xs text-[var(--text-muted)]">
          Data: verified nodes heartbeating to XDC SkyNet (24h window) · Updated {new Date(data.generatedAt).toLocaleString()}
          {!embed && (
            <>
              {' '}· Embed: <code className="text-[var(--cyan)]">/diversity?embed=1</code>
              {' '}· API: <code className="text-[var(--cyan)]">/api/v1/network/client-diversity</code>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
