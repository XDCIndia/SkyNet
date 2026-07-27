'use client';

/**
 * Tx Impact Simulation Panel — Issue #688
 *
 * Renders the transaction impact preview attached to a security alert: when
 * a transaction-bearing alert (contract_event) fires, lib/tx-simulation.ts
 * replays the flagged transaction against parent-block state and stores a
 * balance-change / state-diff preview in skynet.alert_tx_simulations
 * (migration 187), served by /api/v1/alerts/[id]/simulations.
 *
 * Degradation is a status, not an error: failed/unavailable simulations are
 * shown with their recorded reason, and the operator can re-run the
 * simulation manually (POST) — e.g. once archive state becomes available.
 */

import React, { useCallback, useState } from 'react';
import { ChevronDown, ChevronUp, Play, Loader2 } from 'lucide-react';
import { fetchWithAdminAuth } from '@/lib/admin-token';

interface BalanceChange {
  address: string;
  beforeWei: string;
  afterWei: string;
  deltaWei: string;
}

interface StateDiffEntry {
  address: string;
  field: 'nonce' | 'code' | 'storage';
  before: string;
  after: string;
}

interface TxImpactPreview {
  txHash: string;
  chainId: number;
  from: string | null;
  to: string | null;
  valueWei: string;
  blockNumber: number | null;
  simulatedAtBlock: number | null;
  method: 'debug_traceCall' | 'eth_call';
  execution: 'success' | 'reverted';
  revertReason: string | null;
  balanceChanges: BalanceChange[];
  stateDiff: StateDiffEntry[];
}

interface AlertTxSimulation {
  id: number;
  alert_id: number;
  tx_hash: string;
  chain_id: number;
  status: 'completed' | 'unavailable' | 'failed';
  result: TxImpactPreview | Record<string, never>;
  summary: string;
  duration_ms: number | null;
  triggered_by: 'auto' | 'manual';
  error: string | null;
  created_at: string;
}

const XDC_WEI = 10n ** 18n;

function formatWei(wei: string): string {
  try {
    const v = BigInt(wei);
    if (v === 0n) return '0 XDC';
    if (v >= XDC_WEI / 1000n) {
      const whole = v / XDC_WEI;
      const frac = (v % XDC_WEI).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '');
      return `${whole}${frac ? `.${frac}` : ''} XDC`;
    }
    return `${v} wei`;
  } catch {
    return `${wei} wei`;
  }
}

function formatSignedWei(deltaWei: string): string {
  try {
    const v = BigInt(deltaWei);
    if (v === 0n) return '0 XDC';
    return `${v < 0n ? '−' : '+'}${formatWei(v < 0n ? (-v).toString(10) : deltaWei)}`;
  } catch {
    return `${deltaWei} wei`;
  }
}

function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address;
}

function StatusBadge({ status }: { status: AlertTxSimulation['status'] }) {
  const styles = {
    completed: 'bg-[var(--success)]/10 text-[var(--success)]',
    unavailable: 'bg-[var(--warning)]/10 text-[var(--warning)]',
    failed: 'bg-[var(--critical)]/10 text-[var(--critical)]',
  } as const;
  const labels = { completed: 'Simulated', unavailable: 'Unavailable', failed: 'Failed' } as const;
  return (
    <span className={`px-1.5 py-0.5 rounded-xl text-xs font-medium ${styles[status]}`}>
      {labels[status]}
    </span>
  );
}

function SimulationCard({ sim }: { sim: AlertTxSimulation }) {
  const preview = sim.status === 'completed' ? (sim.result as TxImpactPreview) : null;
  return (
    <div className="mt-2 rounded-xl border border-[var(--border-subtle,var(--bg-hover))] bg-[var(--bg-hover)]/30 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={sim.status} />
        <span className="font-mono text-[var(--text-secondary)]">{shortAddress(sim.tx_hash)}</span>
        {preview && (
          <span className={preview.execution === 'reverted' ? 'text-[var(--critical)]' : 'text-[var(--success)]'}>
            {preview.execution === 'reverted'
              ? `would revert${preview.revertReason ? `: ${preview.revertReason}` : ''}`
              : 'executes successfully'}
          </span>
        )}
        <span className="text-[var(--text-tertiary)]">
          {sim.triggered_by} · {sim.duration_ms != null ? `${sim.duration_ms}ms` : '—'} ·{' '}
          {new Date(sim.created_at).toLocaleString()}
        </span>
      </div>

      {sim.status !== 'completed' && (
        <p className="mt-1.5 text-[var(--text-secondary)]">
          {sim.error ?? 'Simulation did not produce a result.'}
        </p>
      )}

      {preview && (
        <>
          {sim.summary && <p className="mt-1.5 text-[var(--text-secondary)]">{sim.summary}</p>}

          {preview.balanceChanges.length > 0 && (
            <div className="mt-2">
              <p className="font-medium text-[var(--text-primary)]">Balance changes</p>
              <ul className="mt-1 space-y-0.5">
                {preview.balanceChanges.map((c, i) => (
                  <li key={`${c.address}-${i}`} className="flex items-center gap-2 font-mono">
                    <span className="text-[var(--text-secondary)]">{shortAddress(c.address)}</span>
                    <span className={c.deltaWei.startsWith('-') ? 'text-[var(--critical)]' : 'text-[var(--success)]'}>
                      {formatSignedWei(c.deltaWei)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.stateDiff.length > 0 && (
            <div className="mt-2">
              <p className="font-medium text-[var(--text-primary)]">State diff</p>
              <ul className="mt-1 space-y-0.5">
                {preview.stateDiff.map((d, i) => (
                  <li key={`${d.address}-${d.field}-${i}`} className="font-mono text-[var(--text-secondary)]">
                    {shortAddress(d.address)} {d.field}: {d.before} → {d.after}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="mt-2 text-[var(--text-tertiary)]">
            Replayed at block {preview.simulatedAtBlock ?? '—'} via {preview.method}
            {preview.method === 'eth_call' && ' (outcome only — node lacks debug_traceCall)'}
          </p>
        </>
      )}
    </div>
  );
}

export default function TxImpactPanel({ alertId }: { alertId: number }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [simulations, setSimulations] = useState<AlertTxSimulation[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchWithAdminAuth(`/api/v1/alerts/${alertId}/simulations`);
      const json = await res.json();
      if (res.ok && json.success) {
        setSimulations(json.simulations);
      } else {
        setError(json.error ?? 'Failed to load simulations');
      }
    } catch (err: any) {
      setError(err?.message ?? 'Network error — check your connection.');
    } finally {
      setLoading(false);
    }
  }, [alertId]);

  const toggle = useCallback(() => {
    setOpen((prev) => {
      if (!prev && simulations === null) void load();
      return !prev;
    });
  }, [load, simulations]);

  const runSimulation = useCallback(async () => {
    setRunning(true);
    setError(null);
    try {
      const res = await fetchWithAdminAuth(`/api/v1/alerts/${alertId}/simulations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = await res.json();
      if (res.ok && json.success) {
        await load();
      } else {
        setError(json.error ?? 'Simulation run failed');
      }
    } catch (err: any) {
      setError(err?.message ?? 'Network error — check your connection.');
    } finally {
      setRunning(false);
    }
  }, [alertId, load]);

  return (
    <div className="mt-2">
      <button
        onClick={toggle}
        aria-expanded={open}
        aria-label={`${open ? 'Collapse' : 'Expand'} transaction impact simulation for alert ${alertId}`}
        className="flex items-center gap-1 text-xs font-medium text-[var(--accent-blue)] hover:underline"
      >
        {open ? <ChevronUp className="w-3 h-3" aria-hidden="true" /> : <ChevronDown className="w-3 h-3" aria-hidden="true" />}
        Tx impact simulation
      </button>

      {open && (
        <div className="mt-1">
          {loading && (
            <p className="mt-2 flex items-center gap-1 text-xs text-[var(--text-tertiary)]">
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> Loading simulation…
            </p>
          )}
          {error && <p className="mt-2 text-xs text-[var(--critical)]">{error}</p>}
          {!loading && simulations && simulations.length === 0 && (
            <p className="mt-2 text-xs text-[var(--text-secondary)]">
              No simulation recorded yet — run one to preview what the flagged transaction does.
            </p>
          )}
          {!loading && simulations?.map((sim) => <SimulationCard key={sim.id} sim={sim} />)}
          {!loading && (
            <button
              onClick={runSimulation}
              disabled={running}
              className="mt-2 flex items-center gap-1 px-2 py-1 text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors disabled:opacity-50"
            >
              {running ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <Play className="w-3 h-3" aria-hidden="true" />}
              {simulations && simulations.length > 0 ? 'Re-run simulation' : 'Run simulation'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
