'use client';

/**
 * Masternode address watchlist — Issue #1159
 *
 * Follow any masternode address (no registered node needed) and choose which
 * events alert: penalty, resignation, reward shortfall, missed seals. Uses
 * /api/v1/watchlist with the admin token (#184 pattern).
 */

import { useCallback, useEffect, useState } from 'react';
import { Eye, Plus, Trash2 } from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';

interface WatchEntry {
  address: string;
  onPenalty: boolean;
  onResign: boolean;
  onRewardShortfall: boolean;
  onMissedSeal: boolean;
}

const TOGGLES: Array<{ key: keyof Omit<WatchEntry, 'address'>; label: string }> = [
  { key: 'onPenalty', label: 'Penalty' },
  { key: 'onResign', label: 'Resign' },
  { key: 'onRewardShortfall', label: 'Reward' },
  { key: 'onMissedSeal', label: 'Missed seals' },
];

export default function WatchlistSection({ operator }: { operator: string }) {
  const [entries, setEntries] = useState<WatchEntry[]>([]);
  const [address, setAddress] = useState('');
  const [toggles, setToggles] = useState({ onPenalty: true, onResign: true, onRewardShortfall: true, onMissedSeal: true });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = (err: unknown, fallback: string) =>
    setError(
      err instanceof MissingAdminTokenError
        ? 'Admin token required — set it on the Alerts page first.'
        : err instanceof Error ? err.message : fallback
    );

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/watchlist?operator=${encodeURIComponent(operator)}`);
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setEntries(json?.data?.watchlist ?? []);
      setError(null);
    } catch (err) {
      fail(err, 'Failed to load watchlist');
    }
  }, [operator]);

  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    setBusy(true);
    try {
      const res = await fetchWithAdminAuth('/api/v1/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operator, address: address.trim(), ...toggles }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setAddress('');
      await load();
    } catch (err) {
      fail(err, 'Failed to add address');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (addr: string) => {
    try {
      const res = await fetchWithAdminAuth(
        `/api/v1/watchlist?operator=${encodeURIComponent(operator)}&address=${encodeURIComponent(addr)}`,
        { method: 'DELETE' }
      );
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error ?? `HTTP ${res.status}`);
      }
      await load();
    } catch (err) {
      fail(err, 'Failed to remove address');
    }
  };

  return (
    <div className="mt-6 rounded-card border border-[var(--border-subtle)] p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
        <Eye className="h-4 w-4 text-[var(--accent-blue)]" /> Watchlist
      </h2>
      <p className="mb-3 text-xs text-[var(--text-muted)]">
        Follow a masternode address you do not run. Alerts go to the configured alert channels.
      </p>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          aria-label="Masternode address to watch"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="xdc… or 0x…"
          className="min-w-[18rem] flex-1 rounded-card border border-[var(--border-subtle)] bg-transparent px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
        />
        {TOGGLES.map((t) => (
          <label key={t.key} className="flex items-center gap-1 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={toggles[t.key]}
              onChange={(e) => setToggles((s) => ({ ...s, [t.key]: e.target.checked }))}
            />
            {t.label}
          </label>
        ))}
        <button
          onClick={add}
          disabled={busy || address.trim() === ''}
          className="flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <Plus className="h-3 w-3" /> Add
        </button>
      </div>

      {error && <p className="mb-2 text-xs text-[var(--critical)]">{error}</p>}

      {entries.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">No watched addresses.</p>
      ) : (
        <ul className="space-y-2">
          {entries.map((e) => (
            <li
              key={e.address}
              className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-xs text-[var(--text-primary)]"
            >
              <span className="font-mono">{e.address}</span>
              <span className="text-[var(--text-muted)]">
                {TOGGLES.filter((t) => e[t.key]).map((t) => t.label).join(', ') || 'no events enabled'}
              </span>
              <button
                aria-label={`Stop watching ${e.address}`}
                onClick={() => remove(e.address)}
                className="rounded-full p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
