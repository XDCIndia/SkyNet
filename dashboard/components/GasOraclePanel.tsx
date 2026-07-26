'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { Fuel, RefreshCw } from 'lucide-react';

/**
 * Gas oracle panel (#494) — shows the { slow, standard, fast } tier estimates
 * with 90% confidence intervals from /api/v1/gas/oracle, plus recent block
 * utilization. Self-fetching on a 30s cadence (matches the API cache TTL);
 * renders nothing until data arrives and degrades silently when the endpoint
 * is unreachable.
 */

interface TierEstimate {
  price: number;
  ci90: { low: number; high: number };
}

interface OracleResponse {
  slow: TierEstimate;
  standard: TierEstimate;
  fast: TierEstimate;
  utilization: number | null;
  sampleSize: number;
  fallback?: boolean;
  degraded?: boolean;
}

const REFRESH_MS = 30_000;

const TIERS: { key: 'slow' | 'standard' | 'fast'; label: string; hint: string; color: string }[] = [
  { key: 'slow', label: 'Slow', hint: 'p25 — cheapest, may wait', color: 'var(--success)' },
  { key: 'standard', label: 'Standard', hint: 'p50 — typical inclusion', color: 'var(--accent-blue)' },
  { key: 'fast', label: 'Fast', hint: 'p75 — priority inclusion', color: 'var(--warning)' },
];

function formatGwei(v: number): string {
  return v >= 10 ? v.toFixed(1) : v.toFixed(2);
}

export default function GasOraclePanel() {
  const [oracle, setOracle] = useState<OracleResponse | null>(null);
  const [error, setError] = useState(false);

  const fetchOracle = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/gas/oracle', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setOracle(await res.json());
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    fetchOracle();
    const id = setInterval(fetchOracle, REFRESH_MS);
    return () => clearInterval(id);
  }, [fetchOracle]);

  if (!oracle && !error) return null;

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Fuel className="w-4 h-4 text-[var(--accent-blue)]" />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Gas Oracle</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">
          {oracle?.fallback ? 'Fallback defaults' : `${oracle?.sampleSize ?? 0} samples · 30s cache`}
        </span>
      </div>

      {error && !oracle ? (
        <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
          <span>Gas oracle temporarily unavailable</span>
          <button
            onClick={fetchOracle}
            className="flex items-center gap-1 px-2 py-1 rounded-xl bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] border border-[var(--border-input)] transition-colors"
          >
            <RefreshCw className="w-3 h-3" />
            Retry
          </button>
        </div>
      ) : oracle ? (
        <>
          <div className="grid grid-cols-3 gap-3">
            {TIERS.map(({ key, label, hint, color }) => {
              const tier = oracle[key];
              return (
                <div
                  key={key}
                  className="rounded-xl p-3 bg-[var(--bg-hover)] border border-[var(--border-subtle)]"
                  title={`${hint}. 90% CI: ${formatGwei(tier.ci90.low)}–${formatGwei(tier.ci90.high)} Gwei`}
                >
                  <p className="text-xs uppercase tracking-wider mb-1" style={{ color }}>
                    {label}
                  </p>
                  <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">
                    {formatGwei(tier.price)}
                    <span className="text-xs font-normal text-[var(--text-muted)] ml-1">Gwei</span>
                  </p>
                  <p className="text-xs text-[var(--text-muted)] mt-1 font-mono-nums">
                    {formatGwei(tier.ci90.low)}–{formatGwei(tier.ci90.high)}
                  </p>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mt-3">
            <span>90% confidence interval shown under each tier</span>
            <span>
              Block utilization:{' '}
              {oracle.utilization !== null ? `${(oracle.utilization * 100).toFixed(0)}%` : '—'}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}
