'use client';

import { useEffect, useState } from 'react';
import { Zap } from 'lucide-react';

interface TpsPanelData {
  chainId: number;
  realtimeTps: number | null;
  maxTps: { value: number; block: number; time: string | null } | null;
  sustainedTps30: { value: number; fromBlock: number; toBlock: number } | null;
  sustainedTps150: { value: number; fromBlock: number; toBlock: number } | null;
  theoreticalTps: number | null;
}

function fmt(n: number | null, decimals = 1): string {
  if (n == null) return '—';
  return n.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * TPS metrics card for /stats?net=<id> — issue #1206 T5.
 *
 * Shows: realtime TPS, max single-block TPS @ block number (linked to
 * explorer when available), sustained 150-block TPS @ block range, and
 * the theoretical ceiling. Fetches from /api/v1/network/benchmarks?chainId=.
 */
export default function TpsPanel({
  chainId,
  explorerBaseUrl,
}: {
  chainId: number;
  explorerBaseUrl: string | null;
}) {
  const [data, setData] = useState<TpsPanelData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    fetch(`/api/v1/network/benchmarks?chainId=${chainId}`)
      .then((r) => r.json())
      .then((res) => {
        if (cancelled) return;
        if (!res.success) throw new Error(res.error || 'benchmarks request failed');
        setData(res.data);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { cancelled = true; };
  }, [chainId]);

  if (error) return null; // silent: TPS card is supplementary
  if (!data) return null;

  // Don't render the card if there's nothing to show.
  if (!data.maxTps && !data.realtimeTps && !data.theoreticalTps) return null;

  const blockLink = (block: number) => {
    if (!explorerBaseUrl) return null;
    return `${explorerBaseUrl.replace(/\/$/, '')}/block/${block}`;
  };

  return (
    <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] p-4 space-y-3">
      <div className="flex items-center gap-2 text-[var(--text-primary)]">
        <Zap className="h-4 w-4 text-[var(--accent-blue)]" aria-hidden />
        <h3 className="text-sm font-semibold">TPS</h3>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        {data.realtimeTps != null && (
          <>
            <dt className="text-[var(--text-secondary)]">Realtime</dt>
            <dd className="font-mono text-[var(--text-primary)] text-right">{fmt(data.realtimeTps)} TPS</dd>
          </>
        )}

        {data.maxTps && (
          <>
            <dt className="text-[var(--text-secondary)]">Max (single block)</dt>
            <dd className="font-mono text-[var(--text-primary)] text-right">
              {fmt(data.maxTps.value)}{' '}
              {blockLink(data.maxTps.block) ? (
                <a
                  href={blockLink(data.maxTps.block)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--accent-blue)] hover:underline"
                >
                  @&nbsp;#{data.maxTps.block.toLocaleString()}
                </a>
              ) : (
                <span className="text-[var(--text-secondary)]">@ #{data.maxTps.block.toLocaleString()}</span>
              )}
            </dd>
          </>
        )}

        {data.sustainedTps150 && (
          <>
            <dt className="text-[var(--text-secondary)]">Sustained (150 blocks)</dt>
            <dd className="font-mono text-[var(--text-primary)] text-right">
              {fmt(data.sustainedTps150.value)}{' '}
              <span className="text-[var(--text-secondary)] text-xs">
                #{data.sustainedTps150.fromBlock.toLocaleString()}–{data.sustainedTps150.toBlock.toLocaleString()}
              </span>
            </dd>
          </>
        )}

        {data.sustainedTps30 && (
          <>
            <dt className="text-[var(--text-secondary)]">Sustained (30 blocks)</dt>
            <dd className="font-mono text-[var(--text-primary)] text-right">
              {fmt(data.sustainedTps30.value)}{' '}
              <span className="text-[var(--text-secondary)] text-xs">
                #{data.sustainedTps30.fromBlock.toLocaleString()}–{data.sustainedTps30.toBlock.toLocaleString()}
              </span>
            </dd>
          </>
        )}

        {data.theoreticalTps != null && (
          <>
            <dt className="text-[var(--text-secondary)]">Ceiling (theoretical)</dt>
            <dd className="font-mono text-[var(--text-secondary)] text-right">{fmt(data.theoreticalTps, 0)} TPS</dd>
          </>
        )}
      </dl>
    </section>
  );
}
