'use client';

import { useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';

interface CalcResponse {
  success: boolean;
  error?: string;
  issues?: string[];
  data?: {
    estimate: {
      perEpochXdc: number;
      monthlyXdc: number;
      yearlyXdc: number;
      perEpochUsd: number | null;
      monthlyUsd: number | null;
      yearlyUsd: number | null;
      apyPct: number | null;
    };
    source: { epoch: number; activeMasternodes: number; xdcUsd: number | null };
    note: string;
  };
}

const fmtXdc = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const fmtUsd = (n: number | null) =>
  n == null ? 'n/a' : `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

const inputCls =
  'w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 text-sm text-[var(--text-primary)]';

/** #1147 — masternode rewards and APY calculator. Estimate only. */
export default function CalculatorPage() {
  const [stake, setStake] = useState('10000000');
  const [signing, setSigning] = useState('100');
  const [commission, setCommission] = useState('0');
  const [res, setRes] = useState<CalcResponse | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const q = new URLSearchParams({
          stake,
          signingRate: String(Number(signing) / 100),
          commissionPct: commission,
        });
        const r = await fetch(`/api/v1/masternodes/calculator?${q}`, { signal: ctl.signal });
        setRes((await r.json()) as CalcResponse);
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setRes({ success: false, error: 'Request failed' });
      } finally {
        if (!ctl.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [stake, signing, commission]);

  const est = res?.success ? res.data?.estimate : null;
  const rows: [string, number | undefined, number | null | undefined][] = est
    ? [
        ['Per epoch', est.perEpochXdc, est.perEpochUsd],
        ['Per month (30 days)', est.monthlyXdc, est.monthlyUsd],
        ['Per year', est.yearlyXdc, est.yearlyUsd],
      ]
    : [];

  return (
    <DashboardLayout>
      <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-1">Masternode rewards calculator</h1>
      <p role="note" className="text-sm text-[var(--text-secondary)] mb-4">
        Estimate only. Not a guarantee of future rewards.
      </p>

      <form
        className="grid gap-4 sm:grid-cols-3 max-w-3xl mb-6"
        onSubmit={(e) => e.preventDefault()}
        aria-label="Rewards inputs"
      >
        <label className="text-xs text-[var(--text-secondary)]">
          Stake (XDC)
          <input className={inputCls} type="number" min={0} value={stake} onChange={(e) => setStake(e.target.value)} />
        </label>
        <label className="text-xs text-[var(--text-secondary)]">
          Signing rate (%)
          <input className={inputCls} type="number" min={0} max={100} value={signing} onChange={(e) => setSigning(e.target.value)} />
        </label>
        <label className="text-xs text-[var(--text-secondary)]">
          Commission (%)
          <input className={inputCls} type="number" min={0} max={100} value={commission} onChange={(e) => setCommission(e.target.value)} />
        </label>
      </form>

      <div aria-live="polite" className="max-w-3xl">
        {res && !res.success && (
          <p className="text-sm text-[var(--critical)]">
            {res.error}
            {res.issues?.length ? `: ${res.issues.join('; ')}` : ''}
          </p>
        )}
        {est && res?.data && (
          <>
            <table className="w-full text-sm mb-3">
              <caption className="sr-only">Estimated rewards</caption>
              <thead>
                <tr className="text-left text-xs text-[var(--text-secondary)]">
                  <th scope="col" className="py-2 font-medium">Period</th>
                  <th scope="col" className="py-2 font-medium">XDC</th>
                  <th scope="col" className="py-2 font-medium">USD</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {rows.map(([label, xdc, usd]) => (
                  <tr key={label}>
                    <th scope="row" className="py-2 text-left font-medium text-[var(--text-primary)]">{label}</th>
                    <td className="py-2 font-mono-nums">{fmtXdc(xdc ?? 0)}</td>
                    <td className="py-2 font-mono-nums">{fmtUsd(usd ?? null)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-sm text-[var(--text-secondary)]">
              Estimated APY: {est.apyPct == null ? 'n/a' : `${est.apyPct.toFixed(2)}%`}
            </p>
            <p className="mt-2 text-xs text-[var(--text-tertiary)]">
              Source: epoch {res.data.source.epoch}, {res.data.source.activeMasternodes} active masternodes
              {res.data.source.xdcUsd == null ? ', no USD price available' : `, XDC/USD ${res.data.source.xdcUsd}`}.{' '}
              {res.data.note}
            </p>
          </>
        )}
        {loading && !res && <p className="text-sm text-[var(--text-tertiary)]">Loading…</p>}
      </div>
    </DashboardLayout>
  );
}
