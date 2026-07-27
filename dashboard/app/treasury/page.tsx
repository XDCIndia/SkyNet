'use client';

/**
 * Treasury Watch — Issue #758
 *
 * Panel for the treasury watch + multisig config-drift monitor: lists the
 * watched foundation/ecosystem wallets with their latest observed balance
 * and Safe config summary (owners, threshold, modules, guard), and lets an
 * operator manage the watchlist without code changes. Reads poll
 * /api/v1/treasury every 60 s; writes (add/remove wallets) use the admin
 * token (#184 pattern).
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Wallet, Plus, RefreshCw, Trash2, AlertTriangle, CheckCircle,
  ShieldCheck, Users, ArrowDownToLine,
} from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { getChainConfig } from '@/lib/chains';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// ─── Types ────────────────────────────────────────────────────────────────────

interface TreasuryWalletView {
  id: number;
  address: string;
  label: string;
  chainId: number;
  walletType: 'safe' | 'eoa';
  severity: 'critical' | 'warning' | 'info';
  isActive: boolean;
  outflowThresholdWei: string;
  balanceWei: string | null;
  balanceAt: string | null;
  config: {
    owners: string[] | null;
    threshold: number | null;
    modules: string[] | null;
    guard: string | null;
  } | null;
  lastConfigChangeAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

interface TreasuryResponse {
  storageReady: boolean;
  wallets: TreasuryWalletView[];
}

const POLL_INTERVAL_MS = 60_000;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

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

function formatTime(ts: string | null): string {
  if (!ts) return '—';
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return '—';
  const diff = Math.floor((Date.now() - ms) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function TreasuryPage() {
  const [data, setData] = useState<TreasuryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [formAddress, setFormAddress] = useState('');
  const [formLabel, setFormLabel] = useState('');
  const [formChainId, setFormChainId] = useState(50);
  const [formType, setFormType] = useState<'safe' | 'eoa'>('safe');
  const [formThreshold, setFormThreshold] = useState('');
  const [formSeverity, setFormSeverity] = useState<'critical' | 'warning' | 'info'>('critical');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/treasury', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.success && json.data) {
        setData(json.data);
        setError(null);
      }
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load treasury watch state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [load]);

  const addWallet = async () => {
    setFormBusy(true);
    setFormError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/treasury/wallets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: formAddress.trim(),
          label: formLabel.trim(),
          chain_id: formChainId,
          wallet_type: formType,
          outflow_threshold_xdc: formThreshold === '' ? 0 : Number(formThreshold),
          severity: formSeverity,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setShowForm(false);
      setFormAddress('');
      setFormLabel('');
      setFormThreshold('');
      await load();
    } catch (err: any) {
      setFormError(
        err instanceof MissingAdminTokenError
          ? 'Admin token required — set it on the Alerts page first.'
          : err?.message ?? 'Failed to add wallet'
      );
    } finally {
      setFormBusy(false);
    }
  };

  const removeWallet = async (id: number) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/treasury/wallets?id=${id}`, {
        method: 'DELETE',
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
          : err?.message ?? 'Failed to remove wallet'
      );
    }
  };

  const wallets = data?.wallets ?? [];

  return (
    <DashboardLayout>
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <Wallet className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Treasury Watch</h1>
            <p className="text-sm text-[var(--text-muted)]">
              Foundation &amp; ecosystem wallet balances, large outflows, and Safe config drift
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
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
            <Plus className="h-3.5 w-3.5" /> Watch wallet
          </button>
        </div>
      </div>

      {data && !data.storageReady && (
        <div className="card-xdc mb-6 flex items-center gap-2 text-sm text-[var(--warning)]">
          <AlertTriangle className="h-4 w-4" />
          Treasury watch storage not initialized yet — apply migration 163 to start collecting data.
        </div>
      )}

      {error && (
        <div className="card-xdc mb-6 flex items-center gap-2 text-sm text-[var(--critical)]">
          <AlertTriangle className="h-4 w-4" /> {error}
        </div>
      )}

      {showForm && (
        <div className="card-xdc mb-6">
          <h2 className="mb-3 text-sm font-medium text-[var(--text-primary)]">Watch a wallet</h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <input
              value={formAddress}
              onChange={(e) => setFormAddress(e.target.value)}
              placeholder="0x… or xdc… address"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <input
              value={formLabel}
              onChange={(e) => setFormLabel(e.target.value)}
              placeholder="Label (e.g. XDC Foundation Ops)"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <select
              value={formChainId}
              onChange={(e) => setFormChainId(Number(e.target.value))}
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            >
              <option value={50}>Mainnet (50)</option>
              <option value={51}>Apothem (51)</option>
            </select>
            <select
              value={formType}
              onChange={(e) => setFormType(e.target.value as 'safe' | 'eoa')}
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            >
              <option value="safe">Safe multisig</option>
              <option value="eoa">Plain wallet (EOA)</option>
            </select>
            <input
              value={formThreshold}
              onChange={(e) => setFormThreshold(e.target.value)}
              placeholder="Outflow alert threshold (XDC, 0 = off)"
              inputMode="decimal"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <select
              value={formSeverity}
              onChange={(e) => setFormSeverity(e.target.value as 'critical' | 'warning' | 'info')}
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            >
              <option value="critical">critical</option>
              <option value="warning">warning</option>
              <option value="info">info</option>
            </select>
          </div>
          {formError && (
            <p className="mt-3 text-xs text-[var(--critical)]">{formError}</p>
          )}
          <div className="mt-3 flex gap-2">
            <button
              onClick={addWallet}
              disabled={formBusy || !formAddress.trim() || !formLabel.trim()}
              className="rounded-xl bg-[var(--accent-blue)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {formBusy ? 'Adding…' : 'Add wallet'}
            </button>
            <button
              onClick={() => setShowForm(false)}
              className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="card-xdc text-sm text-[var(--text-muted)]">Loading treasury watch…</div>
      ) : wallets.length === 0 ? (
        <div className="card-xdc flex flex-col items-center gap-2 py-10 text-center">
          <Wallet className={`${ICON_EMPTY} text-[var(--text-muted)]`} />
          <p className="text-sm text-[var(--text-muted)]">
            No wallets watched yet — add a foundation or ecosystem wallet to start monitoring
            balances, outflows and Safe config drift.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {wallets.map((w) => (
            <div key={w.id} className="card-xdc overflow-hidden">
              <div className="mb-3 flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-[var(--text-primary)]">{w.label}</span>
                    <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]">
                      {getChainConfig(w.chainId).network}
                    </span>
                    <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]">
                      {w.walletType}
                    </span>
                    {!w.isActive && (
                      <span className="rounded-full bg-[var(--warning)]/15 px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--warning)]">
                        paused
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-xs text-[var(--text-muted)]" title={w.address}>
                    {shortAddr(w.address)}
                  </span>
                </div>
                <button
                  onClick={() => removeWallet(w.id)}
                  title="Remove from watchlist"
                  className="rounded-xl p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--critical)]"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>

              {w.lastError && (
                <div className="mb-3 flex items-center gap-2 rounded-xl bg-[var(--critical)]/10 px-3 py-2 text-xs text-[var(--critical)]">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {w.lastError}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                  <div className="mb-1 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    <ArrowDownToLine className="h-3.5 w-3.5" /> Balance
                  </div>
                  <div className="text-base font-medium text-[var(--text-primary)]">
                    {formatXdc(w.balanceWei)} XDC
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    updated {formatTime(w.balanceAt)}
                  </div>
                </div>

                <div className="rounded-xl border border-[var(--border-subtle)] p-3">
                  <div className="mb-1 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                    <ShieldCheck className="h-3.5 w-3.5" /> Safe config
                  </div>
                  {w.walletType !== 'safe' ? (
                    <div className="text-xs text-[var(--text-muted)]">n/a — plain wallet</div>
                  ) : w.config?.owners == null ? (
                    <div className="text-xs text-[var(--text-muted)]">awaiting first poll</div>
                  ) : (
                    <>
                      <div className="flex items-center gap-1.5 text-base font-medium text-[var(--text-primary)]">
                        <Users className="h-4 w-4" />
                        {w.config.threshold ?? '—'}-of-{w.config.owners.length}
                      </div>
                      <div className="text-xs text-[var(--text-muted)]">
                        {w.config.modules != null ? `${w.config.modules.length} module(s)` : 'modules unknown'}
                        {' · guard '}
                        {w.config.guard == null || w.config.guard === ZERO_ADDRESS
                          ? 'none'
                          : shortAddr(w.config.guard)}
                      </div>
                    </>
                  )}
                </div>
              </div>

              <div className="mt-3 flex items-center justify-between text-xs text-[var(--text-muted)]">
                <span className="flex items-center gap-1.5">
                  <CheckCircle className="h-3.5 w-3.5" />
                  Outflow alert at ≥ {formatXdc(w.outflowThresholdWei)} XDC
                </span>
                <span>
                  Last config change: {formatTime(w.lastConfigChangeAt)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </DashboardLayout>
  );
}
