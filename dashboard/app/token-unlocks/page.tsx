'use client';

/**
 * Token Unlocks — Issue #689
 *
 * Timeline view of token unlock and vesting schedules: per-token
 * locked/unlocked totals with the next upcoming unlock, a merged
 * chronological timeline of TGE / cliff / vest events (past events dimmed),
 * and per-schedule progress. Reads poll /api/v1/token-unlocks every 60 s;
 * schedule management (add/remove) uses the admin token (#184 pattern),
 * like the treasury watch panel.
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Hourglass, Plus, RefreshCw, Trash2, AlertTriangle, Lock, LockOpen,
  CalendarClock, Sparkles,
} from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import { formatTokenAmount } from '@/lib/token-unlocks';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// ─── Types ────────────────────────────────────────────────────────────────────

interface ScheduleView {
  id: number;
  tokenSymbol: string;
  label: string;
  chainId: number;
  decimals: number;
  totalAmount: string;
  tgeAmount: string;
  startAt: string;
  cliffAt: string | null;
  endAt: string;
  interval: 'once' | 'monthly' | 'quarterly';
  notes: string | null;
  unlockedAmount: string;
  lockedAmount: string;
}

interface TimelineEvent {
  scheduleId: number;
  tokenSymbol: string;
  label: string;
  kind: 'tge' | 'cliff' | 'vest';
  unlockAt: string;
  amount: string;
  past: boolean;
}

interface TokenSummary {
  tokenSymbol: string;
  totalAmount: string;
  unlockedAmount: string;
  lockedAmount: string;
  nextUnlockAt: string | null;
  nextUnlockAmount: string | null;
}

interface TokenUnlocksResponse {
  storageReady: boolean;
  schedules: ScheduleView[];
  timeline: TimelineEvent[];
  summary: TokenSummary[];
}

const POLL_INTERVAL_MS = 60_000;
/** Render at most this many timeline events around "now" so a long history
 *  of monthly vest events doesn't flood the page. */
const TIMELINE_WINDOW = 60;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function decimalsFor(schedules: ScheduleView[], symbol: string): number {
  return schedules.find((s) => s.tokenSymbol === symbol)?.decimals ?? 18;
}

function formatDate(ts: string): string {
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return '—';
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
  });
}

function countdown(ts: string): string {
  const diff = Date.parse(ts) - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return '';
  const days = Math.floor(diff / 86_400_000);
  if (days >= 1) return `in ${days}d`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours >= 1) return `in ${hours}h`;
  return `in ${Math.max(1, Math.floor(diff / 60_000))}m`;
}

function kindBadge(kind: TimelineEvent['kind']): { text: string; className: string } {
  switch (kind) {
    case 'tge':
      return { text: 'TGE', className: 'bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]' };
    case 'cliff':
      return { text: 'Cliff', className: 'bg-[var(--warning)]/15 text-[var(--warning)]' };
    default:
      return { text: 'Vest', className: 'bg-[var(--success)]/15 text-[var(--success)]' };
  }
}

/** Pick TIMELINE_WINDOW events centered on the first upcoming event. */
function windowTimeline(timeline: TimelineEvent[]): TimelineEvent[] {
  if (timeline.length <= TIMELINE_WINDOW) return timeline;
  const firstUpcoming = timeline.findIndex((e) => !e.past);
  const pivot = firstUpcoming === -1 ? timeline.length : firstUpcoming;
  const start = Math.max(0, Math.min(pivot - TIMELINE_WINDOW / 2, timeline.length - TIMELINE_WINDOW));
  return timeline.slice(start, start + TIMELINE_WINDOW);
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function TokenUnlocksPage() {
  const [data, setData] = useState<TokenUnlocksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [formSymbol, setFormSymbol] = useState('XDC');
  const [formLabel, setFormLabel] = useState('');
  const [formTotal, setFormTotal] = useState('');
  const [formTge, setFormTge] = useState('');
  const [formStart, setFormStart] = useState('');
  const [formCliff, setFormCliff] = useState('');
  const [formEnd, setFormEnd] = useState('');
  const [formInterval, setFormInterval] = useState<'once' | 'monthly' | 'quarterly'>('monthly');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/token-unlocks', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.success && json.data) {
        setData(json.data);
        setError(null);
      }
    } catch (err: any) {
      setError(err?.message ?? 'Failed to load token unlock state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [load]);

  const adminError = (err: unknown, fallback: string) =>
    err instanceof MissingAdminTokenError
      ? 'Admin token required — set it on the Alerts page first.'
      : err instanceof Error ? err.message : fallback;

  const addSchedule = async () => {
    setFormBusy(true);
    setFormError(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/token-unlocks/schedules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token_symbol: formSymbol.trim(),
          label: formLabel.trim(),
          total_amount: formTotal.trim(),
          tge_amount: formTge.trim() === '' ? '0' : formTge.trim(),
          start_at: new Date(formStart).toISOString(),
          cliff_at: formCliff === '' ? null : new Date(formCliff).toISOString(),
          end_at: new Date(formEnd).toISOString(),
          interval: formInterval,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setShowForm(false);
      setFormLabel('');
      setFormTotal('');
      setFormTge('');
      setFormStart('');
      setFormCliff('');
      setFormEnd('');
      await load();
    } catch (err: any) {
      setFormError(adminError(err, 'Failed to add schedule'));
    } finally {
      setFormBusy(false);
    }
  };

  const removeSchedule = async (id: number) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/token-unlocks/schedules?id=${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error ?? `HTTP ${res.status}`);
      }
      await load();
    } catch (err: any) {
      setError(adminError(err, 'Failed to remove schedule'));
    }
  };

  const schedules = data?.schedules ?? [];
  const timeline = windowTimeline(data?.timeline ?? []);
  const summary = data?.summary ?? [];
  const formValid =
    formSymbol.trim() !== '' &&
    formLabel.trim() !== '' &&
    formTotal.trim() !== '' &&
    formStart !== '' &&
    formEnd !== '';

  return (
    <DashboardLayout>
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <Hourglass className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Token Unlocks</h1>
            <p className="text-sm text-[var(--text-muted)]">
              Vesting schedules and upcoming token unlocks on one timeline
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
            <Plus className="h-3.5 w-3.5" /> Add schedule
          </button>
        </div>
      </div>

      {data && !data.storageReady && (
        <div className="card-xdc mb-6 flex items-center gap-2 text-sm text-[var(--warning)]">
          <AlertTriangle className="h-4 w-4" />
          Token unlock storage not initialized yet — apply migration 193 to start tracking vesting schedules.
        </div>
      )}

      {error && (
        <div className="card-xdc mb-6 flex items-center gap-2 text-sm text-[var(--critical)]">
          <AlertTriangle className="h-4 w-4" /> {error}
        </div>
      )}

      {showForm && (
        <div className="card-xdc mb-6">
          <h2 className="mb-3 text-sm font-medium text-[var(--text-primary)]">Add a vesting schedule</h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <input
              value={formSymbol}
              onChange={(e) => setFormSymbol(e.target.value)}
              placeholder="Token symbol (e.g. XDC)"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <input
              value={formLabel}
              onChange={(e) => setFormLabel(e.target.value)}
              placeholder="Label (e.g. Team allocation)"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <select
              value={formInterval}
              onChange={(e) => setFormInterval(e.target.value as 'once' | 'monthly' | 'quarterly')}
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            >
              <option value="once">Single unlock</option>
              <option value="monthly">Monthly vesting</option>
              <option value="quarterly">Quarterly vesting</option>
            </select>
            <input
              value={formTotal}
              onChange={(e) => setFormTotal(e.target.value)}
              placeholder="Total amount (whole tokens)"
              inputMode="decimal"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <input
              value={formTge}
              onChange={(e) => setFormTge(e.target.value)}
              placeholder="TGE amount (optional, whole tokens)"
              inputMode="decimal"
              className="rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <div />
            <label className="text-xs text-[var(--text-muted)]">
              Vesting start
              <input
                type="date"
                value={formStart}
                onChange={(e) => setFormStart(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
              />
            </label>
            <label className="text-xs text-[var(--text-muted)]">
              Cliff (optional)
              <input
                type="date"
                value={formCliff}
                onChange={(e) => setFormCliff(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
              />
            </label>
            <label className="text-xs text-[var(--text-muted)]">
              Vesting end
              <input
                type="date"
                value={formEnd}
                onChange={(e) => setFormEnd(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-transparent px-3 py-2 text-sm text-[var(--text-primary)]"
              />
            </label>
          </div>
          {formError && (
            <p className="mt-3 text-xs text-[var(--critical)]">{formError}</p>
          )}
          <div className="mt-3 flex gap-2">
            <button
              onClick={addSchedule}
              disabled={formBusy || !formValid}
              className="rounded-xl bg-[var(--accent-blue)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {formBusy ? 'Adding…' : 'Add schedule'}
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
        <div className="card-xdc text-sm text-[var(--text-muted)]">Loading token unlocks…</div>
      ) : schedules.length === 0 ? (
        <div className="card-xdc flex flex-col items-center gap-2 py-10 text-center">
          <Hourglass className={`${ICON_EMPTY} text-[var(--text-muted)]`} />
          <p className="text-sm text-[var(--text-muted)]">
            No vesting schedules yet — add one to track upcoming token unlocks on the timeline.
          </p>
        </div>
      ) : (
        <>
          {/* Per-token totals */}
          <div className="mb-6 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {summary.map((s) => {
              const decimals = decimalsFor(schedules, s.tokenSymbol);
              const total = BigInt(s.totalAmount || '0');
              const unlocked = BigInt(s.unlockedAmount || '0');
              const pct = total > 0n ? Number((unlocked * 10_000n) / total) / 100 : 0;
              return (
                <div key={s.tokenSymbol} className="card-xdc">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-sm font-medium text-[var(--text-primary)]">{s.tokenSymbol}</span>
                    <span className="text-xs text-[var(--text-muted)]">{pct}% unlocked</span>
                  </div>
                  <div className="mb-3 h-2 overflow-hidden rounded-full bg-[var(--bg-hover)]">
                    <div className="h-full rounded-full bg-[var(--accent-blue)]" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-sm">
                    <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <LockOpen className="h-3.5 w-3.5 text-[var(--success)]" />
                      {formatTokenAmount(s.unlockedAmount, decimals)} unlocked
                    </div>
                    <div className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <Lock className="h-3.5 w-3.5 text-[var(--warning)]" />
                      {formatTokenAmount(s.lockedAmount, decimals)} locked
                    </div>
                  </div>
                  {s.nextUnlockAt && (
                    <div className="mt-3 flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
                      <CalendarClock className="h-3.5 w-3.5" />
                      Next unlock: {formatTokenAmount(s.nextUnlockAmount ?? '0', decimals)} {s.tokenSymbol}{' '}
                      on {formatDate(s.nextUnlockAt)} ({countdown(s.nextUnlockAt)})
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Merged unlock timeline */}
          <div className="card-xdc mb-6">
            <h2 className="mb-4 text-sm font-medium text-[var(--text-primary)]">Unlock timeline</h2>
            <ol className="relative ml-3 border-l border-[var(--border-subtle)]">
              {timeline.map((event, i) => {
                const badge = kindBadge(event.kind);
                const decimals = decimalsFor(schedules, event.tokenSymbol);
                const isNext = !event.past && (i === 0 || timeline[i - 1]?.past);
                return (
                  <li key={`${event.scheduleId}-${event.unlockAt}-${event.kind}`} className="relative mb-4 ml-6 last:mb-0">
                    <span
                      className={`absolute -left-[31px] flex h-4 w-4 items-center justify-center rounded-full border ${
                        event.past
                          ? 'border-[var(--border-subtle)] bg-[var(--bg-hover)]'
                          : 'border-[var(--accent-blue)] bg-[var(--accent-blue)]'
                      }`}
                    />
                    <div className={event.past ? 'opacity-50' : ''}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-[var(--text-primary)]">
                          {formatTokenAmount(event.amount, decimals)} {event.tokenSymbol}
                        </span>
                        <span className={`rounded-full px-2 py-0.5 text-xs uppercase tracking-wide ${badge.className}`}>
                          {badge.text}
                        </span>
                        {isNext && (
                          <span className="flex items-center gap-1 rounded-full bg-[var(--accent-blue)]/15 px-2 py-0.5 text-xs text-[var(--accent-blue)]">
                            <Sparkles className="h-3 w-3" /> next
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[var(--text-muted)]">
                        {event.label} · {formatDate(event.unlockAt)}
                        {!event.past && countdown(event.unlockAt) !== '' && ` · ${countdown(event.unlockAt)}`}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* Per-schedule progress */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {schedules.map((s) => {
              const total = BigInt(s.totalAmount || '0');
              const unlocked = BigInt(s.unlockedAmount || '0');
              const pct = total > 0n ? Number((unlocked * 10_000n) / total) / 100 : 0;
              return (
                <div key={s.id} className="card-xdc overflow-hidden">
                  <div className="mb-3 flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-[var(--text-primary)]">{s.label}</span>
                        <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]">
                          {s.tokenSymbol}
                        </span>
                        <span className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]">
                          {s.interval}
                        </span>
                      </div>
                      <span className="text-xs text-[var(--text-muted)]">
                        {formatDate(s.startAt)} → {formatDate(s.endAt)}
                        {s.cliffAt && ` · cliff ${formatDate(s.cliffAt)}`}
                      </span>
                    </div>
                    <button
                      onClick={() => removeSchedule(s.id)}
                      title="Remove schedule"
                      className="rounded-xl p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--critical)]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="mb-2 h-2 overflow-hidden rounded-full bg-[var(--bg-hover)]">
                    <div className="h-full rounded-full bg-[var(--accent-blue)]" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                    <span>
                      {formatTokenAmount(s.unlockedAmount, s.decimals)} / {formatTokenAmount(s.totalAmount, s.decimals)}{' '}
                      {s.tokenSymbol} unlocked ({pct}%)
                    </span>
                    {BigInt(s.tgeAmount || '0') > 0n && (
                      <span>TGE {formatTokenAmount(s.tgeAmount, s.decimals)}</span>
                    )}
                  </div>
                  {s.notes && (
                    <p className="mt-2 text-xs text-[var(--text-muted)]">{s.notes}</p>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </DashboardLayout>
  );
}
