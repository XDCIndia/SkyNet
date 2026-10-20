'use client';

/**
 * Operator Portfolio — Issue #743
 *
 * Single ops view for one masternode operator: aggregate uptime, all-time
 * rewards, and active alerts across every node attributed to the operator
 * (#646 attribution), plus the resignation/unbonding tracker with a live
 * countdown to the end of the 30-day unlock window. Operators can record a
 * resignation and mark a withdrawal (admin token, #184 pattern). Reads poll
 * the portfolio + lifecycle endpoints every 60 s.
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Briefcase, RefreshCw, AlertTriangle, Clock, CheckCircle, Plus, Coins,
  Activity, Bell, Hourglass,
} from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { ICON_CARD } from '@/lib/design-tokens';
import WatchlistSection from './WatchlistSection';

// ─── Types ────────────────────────────────────────────────────────────────────

interface UnbondingCountdown {
  state: 'unbonding' | 'withdrawable';
  remainingMs: number;
  remainingDays: number;
  elapsedPct: number;
}

interface UnbondingEntry {
  address: string;
  owner: string | null;
  operatorSlug: string | null;
  stakeWei: string | null;
  resignedAt: string;
  unlockAt: string;
  status: 'unbonding' | 'withdrawable' | 'withdrawn' | 'cancelled';
  withdrawnAt: string | null;
  countdown: UnbondingCountdown;
}

interface PortfolioNode {
  nodeKey: string;
  coinbase: string | null;
  uptimePercent: number | null;
  totalRewardWei: string | null;
  activeAlerts: number | null;
  lifecycle: UnbondingEntry[];
}

interface OperatorPortfolio {
  operatorSlug: string;
  nodeCount: number;
  avgUptimePercent: number | null;
  totalRewardWei: string | null;
  activeAlerts: number | null;
  unbondingCount: number;
  withdrawableCount: number;
  nodes: PortfolioNode[];
}

interface OperatorOption {
  slug: string;
  name: string;
  nodeCount?: number;
}

const POLL_INTERVAL_MS = 60_000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatXdc(wei: string | null): string {
  if (wei == null) return '—';
  try {
    const value = BigInt(wei);
    const whole = value / 10n ** 18n;
    const frac = (value % 10n ** 18n) / 10n ** 14n;
    const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return frac === 0n ? wholeStr : `${wholeStr}.${frac.toString().padStart(4, '0').replace(/0+$/, '')}`;
  } catch {
    return '—';
  }
}

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
}

function formatDate(ts: string): string {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? '—' : new Date(ms).toLocaleDateString();
}

function countdownLabel(entry: UnbondingEntry): string {
  if (entry.status === 'withdrawn') return 'Withdrawn';
  if (entry.status === 'cancelled') return 'Cancelled';
  if (entry.status === 'withdrawable' || entry.countdown.state === 'withdrawable') {
    return 'Withdrawable now';
  }
  const days = entry.countdown.remainingDays;
  return `${days} day${days === 1 ? '' : 's'} left`;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function PortfolioPage() {
  const [operators, setOperators] = useState<OperatorOption[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [portfolio, setPortfolio] = useState<OperatorPortfolio | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [formAddress, setFormAddress] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/v1/operators', { cache: 'no-store' });
        const json = await res.json();
        const list: OperatorOption[] = json?.data?.operators ?? [];
        setOperators(list);
        if (list.length > 0) setSelected((s) => s || list[0]?.slug || '');
      } catch {
        // Operator list is a convenience; the slug can still be typed manually.
      }
    })();
  }, []);

  const load = useCallback(async () => {
    if (selected === '') {
      setPortfolio(null);
      setLoading(false);
      return;
    }
    try {
      const res = await fetch(`/api/v1/operators/${encodeURIComponent(selected)}/portfolio`, {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.success && json.data) {
        setPortfolio(json.data.portfolio);
        setError(null);
      }
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load operator portfolio');
    } finally {
      setLoading(false);
    }
  }, [selected]);

  useEffect(() => {
    setLoading(true);
    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [load]);

  const recordResignation = async () => {
    setFormBusy(true);
    setFormError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/masternodes/lifecycle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: formAddress.trim(), operator: selected || undefined }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setShowForm(false);
      setFormAddress('');
      await load();
    } catch (err: any) {
      setFormError(
        err instanceof MissingAdminTokenError
          ? 'Admin token required — set it on the Alerts page first.'
          : err?.message ?? 'Failed to record resignation'
      );
    } finally {
      setFormBusy(false);
    }
  };

  const markWithdrawn = async (address: string) => {
    try {
      const res = await fetchWithAdminAuth('/api/v1/masternodes/lifecycle', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error ?? `HTTP ${res.status}`);
      }
      await load();
    } catch (err: any) {
      setError(
        err instanceof MissingAdminTokenError
          ? 'Admin token required — set it on the Alerts page first.'
          : err?.message ?? 'Failed to mark withdrawal'
      );
    }
  };

  const lifecycleEntries: UnbondingEntry[] =
    portfolio?.nodes.flatMap((n) => n.lifecycle) ?? [];
  const activeLifecycle = lifecycleEntries.filter(
    (e) => e.status === 'unbonding' || e.status === 'withdrawable'
  );

  const cards = [
    {
      label: 'Masternodes',
      value: portfolio ? String(portfolio.nodeCount) : '—',
      icon: <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />,
    },
    {
      label: 'Avg uptime',
      value:
        portfolio?.avgUptimePercent != null ? `${portfolio.avgUptimePercent.toFixed(2)}%` : '—',
      icon: <CheckCircle className={`${ICON_CARD} text-[var(--success)]`} />,
    },
    {
      label: 'Total rewards (XDC)',
      value: portfolio ? formatXdc(portfolio.totalRewardWei) : '—',
      icon: <Coins className={`${ICON_CARD} text-[var(--warning)]`} />,
    },
    {
      label: 'Active alerts',
      value: portfolio?.activeAlerts != null ? String(portfolio.activeAlerts) : '—',
      icon: <Bell className={`${ICON_CARD} text-[var(--critical)]`} />,
    },
    {
      label: 'Unbonding',
      value: portfolio ? String(portfolio.unbondingCount) : '—',
      icon: <Hourglass className={`${ICON_CARD} text-[var(--warning)]`} />,
    },
    {
      label: 'Withdrawable',
      value: portfolio ? String(portfolio.withdrawableCount) : '—',
      icon: <Clock className={`${ICON_CARD} text-[var(--success)]`} />,
    },
  ];

  return (
    <DashboardLayout>
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <Briefcase className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Operator Portfolio</h1>
            <p className="text-sm text-[var(--text-muted)]">
              Uptime, rewards, alerts, and unbonding countdowns across one operator&apos;s fleet
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input
            list="operator-slugs"
            value={selected}
            onChange={(e) => setSelected(e.target.value.trim().toLowerCase())}
            placeholder="operator slug"
            className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-1.5 text-xs text-[var(--text-primary)]"
          />
          <datalist id="operator-slugs">
            {operators.map((o) => (
              <option key={o.slug} value={o.slug}>
                {o.name}
              </option>
            ))}
          </datalist>
          <button
            onClick={load}
            className="flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
          <button
            onClick={() => setShowForm((v) => !v)}
            className="flex items-center gap-1.5 rounded-xl bg-[var(--accent-blue)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" /> Record resignation
          </button>
        </div>
      </div>

      {showForm && (
        <div className="mb-6 rounded-card border border-[var(--border-subtle)] p-4">
          <h2 className="mb-2 text-sm font-medium text-[var(--text-primary)]">
            Record a masternode resignation
          </h2>
          <p className="mb-3 text-xs text-[var(--text-muted)]">
            Starts the 30-day unbonding countdown for the candidate address.
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <input
              value={formAddress}
              onChange={(e) => setFormAddress(e.target.value)}
              placeholder="0x… candidate address"
              className="w-96 rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-1.5 text-xs text-[var(--text-primary)]"
            />
            <button
              onClick={recordResignation}
              disabled={formBusy || formAddress.trim() === ''}
              className="rounded-xl bg-[var(--accent-blue)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {formBusy ? 'Recording…' : 'Record'}
            </button>
          </div>
          {formError && (
            <p className="mt-2 flex items-center gap-1.5 text-xs text-[var(--critical)]">
              <AlertTriangle className="h-3.5 w-3.5" /> {formError}
            </p>
          )}
        </div>
      )}

      {error && (
        <div className="mb-6 flex items-center gap-2 rounded-card border border-[var(--critical)] p-4 text-sm text-[var(--critical)]">
          <AlertTriangle className="h-4 w-4" /> {error}
        </div>
      )}

      {selected === '' ? (
        <div className="rounded-card border border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-muted)]">
          Select an operator to view their portfolio.
        </div>
      ) : loading && portfolio == null ? (
        <div className="rounded-card border border-[var(--border-subtle)] p-10 text-center text-sm text-[var(--text-muted)]">
          Loading portfolio…
        </div>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            {cards.map((card) => (
              <div
                key={card.label}
                className="rounded-card border border-[var(--border-subtle)] p-4"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs text-[var(--text-muted)]">{card.label}</span>
                  {card.icon}
                </div>
                <div className="text-2xl font-medium text-[var(--text-primary)]">{card.value}</div>
              </div>
            ))}
          </div>

          <div className="mb-6 rounded-card border border-[var(--border-subtle)] p-4">
            <h2 className="mb-3 text-sm font-medium text-[var(--text-primary)]">
              Unbonding countdown
            </h2>
            {activeLifecycle.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">
                No masternodes in resignation — no unbonding entries.
              </p>
            ) : (
              <div className="space-y-3">
                {activeLifecycle.map((entry) => (
                  <div
                    key={`${entry.address}:${entry.resignedAt}`}
                    className="rounded-xl border border-[var(--border-subtle)] p-3"
                  >
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="text-xs text-[var(--text-primary)]">
                        <span className="font-mono">{shortAddr(entry.address)}</span>
                        {entry.stakeWei != null && (
                          <span className="ml-2 text-[var(--text-muted)]">
                            {formatXdc(entry.stakeWei)} XDC in flight
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span
                          className={`text-xs font-medium ${
                            entry.status === 'withdrawable' ||
                            entry.countdown.state === 'withdrawable'
                              ? 'text-[var(--success)]'
                              : 'text-[var(--warning)]'
                          }`}
                        >
                          {countdownLabel(entry)}
                        </span>
                        {(entry.status === 'withdrawable' ||
                          entry.countdown.state === 'withdrawable') && (
                          <button
                            onClick={() => markWithdrawn(entry.address)}
                            className="rounded-full border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            Mark withdrawn
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                      <div
                        className="h-full rounded-full bg-[var(--accent-blue)]"
                        style={{ width: `${entry.countdown.elapsedPct}%` }}
                      />
                    </div>
                    <div className="mt-1 flex justify-between text-xs text-[var(--text-muted)]">
                      <span>Resigned {formatDate(entry.resignedAt)}</span>
                      <span>Unlocks {formatDate(entry.unlockAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-card border border-[var(--border-subtle)] p-4">
            <h2 className="mb-3 text-sm font-medium text-[var(--text-primary)]">Masternodes</h2>
            {(portfolio?.nodes.length ?? 0) === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">
                No nodes attributed to this operator yet.
              </p>
            ) : (
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-[var(--text-muted)]">
                    <th className="pb-2 font-medium">Node</th>
                    <th className="pb-2 font-medium">Coinbase</th>
                    <th className="pb-2 font-medium">Uptime</th>
                    <th className="pb-2 font-medium">Rewards (XDC)</th>
                    <th className="pb-2 font-medium">Active alerts</th>
                  </tr>
                </thead>
                <tbody>
                  {portfolio?.nodes.map((node) => (
                    <tr
                      key={node.nodeKey}
                      className="border-t border-[var(--border-subtle)] text-[var(--text-primary)]"
                    >
                      <td className="py-2">{node.nodeKey}</td>
                      <td className="py-2 font-mono">
                        {node.coinbase != null ? shortAddr(node.coinbase) : '—'}
                      </td>
                      <td className="py-2">
                        {node.uptimePercent != null ? `${node.uptimePercent.toFixed(2)}%` : '—'}
                      </td>
                      <td className="py-2">{formatXdc(node.totalRewardWei)}</td>
                      <td className="py-2">
                        {node.activeAlerts != null ? node.activeAlerts : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {selected !== '' && <WatchlistSection operator={selected} />}
    </DashboardLayout>
  );
}
