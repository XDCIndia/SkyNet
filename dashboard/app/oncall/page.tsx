'use client';

/**
 * On-call Rotations — Issue #637
 *
 * On-call schedule management: schedule list with a "current on-call" badge,
 * an upcoming-shift timeline per selected schedule, and forms for creating
 * schedules (weekly/daily/custom cadence, per-schedule time zone) and PTO /
 * swap overrides. Reads poll /api/v1/oncall/schedules and .../:id/current
 * every 60 s; writes use the admin token (#184 pattern), like the
 * token-unlocks page.
 */

import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import {
  CalendarClock, Plus, RefreshCw, Trash2, AlertTriangle, UserCheck,
  PhoneCall, Clock, Globe,
} from 'lucide-react';
import { fetchWithAdminAuth, MissingAdminTokenError, getAdminToken, setAdminToken } from '@/lib/admin-token';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

// ─── Types ────────────────────────────────────────────────────────────────────

interface LayerView {
  id?: number;
  layerIndex: number;
  rotationType: 'daily' | 'weekly' | 'custom';
  participants: Array<{ user: string }>;
  startAt: string;
  handoffIntervalDays?: number;
}

interface ScheduleView {
  id: number;
  name: string;
  description: string | null;
  timeZone: string;
  isActive: boolean;
  layers: LayerView[];
}

interface CurrentView {
  participant: { user: string } | null;
  source: 'override' | 'layer' | 'none';
  nextHandoffAt: string | null;
  override: { userRef: string; endsAt: string; reason?: string | null } | null;
}

interface ShiftView {
  participant: { user: string };
  startsAt: string;
  endsAt: string;
  overriddenBy: string | null;
}

interface CurrentResponse {
  schedule: ScheduleView;
  current: CurrentView;
  upcoming: ShiftView[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 60_000;

function formatDateTime(ts: string | null | undefined): string {
  if (!ts) return '—';
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return '—';
  return new Date(ms).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function rotationLabel(layer: LayerView): string {
  if (layer.rotationType === 'custom') return `every ${layer.handoffIntervalDays ?? '?'}d`;
  return layer.rotationType;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function OnCallPage() {
  const [schedules, setSchedules] = useState<ScheduleView[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [current, setCurrent] = useState<CurrentResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adminToken, setAdminTokenInput] = useState('');

  // Create-schedule form
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [timeZone, setTimeZone] = useState('UTC');
  const [rotationType, setRotationType] = useState<'daily' | 'weekly' | 'custom'>('weekly');
  const [intervalDays, setIntervalDays] = useState('7');
  const [participants, setParticipants] = useState('');
  const [startAt, setStartAt] = useState('');

  // Override form
  const [overrideUser, setOverrideUser] = useState('');
  const [overrideStart, setOverrideStart] = useState('');
  const [overrideEnd, setOverrideEnd] = useState('');
  const [overrideReason, setOverrideReason] = useState('');

  const loadSchedules = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/oncall/schedules');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      const list: ScheduleView[] = json.data?.schedules ?? [];
      setSchedules(list);
      setSelectedId((prev) => prev ?? list[0]?.id ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadCurrent = useCallback(async (id: number) => {
    try {
      const res = await fetch(`/api/v1/oncall/schedules/${id}/current`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setCurrent(json.data);
    } catch {
      setCurrent(null);
    }
  }, []);

  useEffect(() => {
    loadSchedules();
    const t = setInterval(loadSchedules, POLL_INTERVAL_MS);
    return () => clearInterval(t);
  }, [loadSchedules]);

  useEffect(() => {
    if (selectedId == null) return;
    loadCurrent(selectedId);
    const t = setInterval(() => loadCurrent(selectedId), POLL_INTERVAL_MS);
    return () => clearInterval(t);
  }, [selectedId, loadCurrent]);

  async function handleWrite(fn: () => Promise<Response>, successMessage: string) {
    setNotice(null);
    setError(null);
    try {
      const res = await fn();
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setNotice(successMessage);
      await loadSchedules();
      if (selectedId != null) await loadCurrent(selectedId);
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setError('Admin token required for writes — enter it above.');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  function createSchedule() {
    const users = participants.split(',').map((u) => u.trim()).filter(Boolean);
    return handleWrite(
      () =>
        fetchWithAdminAuth('/api/v1/oncall/schedules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            timeZone,
            layers: [
              {
                rotationType,
                handoffIntervalDays: Number(intervalDays),
                participants: users.map((user) => ({ user })),
                startAt: startAt ? new Date(startAt).toISOString() : new Date().toISOString(),
              },
            ],
          }),
        }),
      'Schedule created.'
    ).then(() => {
      setShowCreate(false);
      setName('');
      setParticipants('');
      setStartAt('');
    });
  }

  function createOverride() {
    if (selectedId == null) return Promise.resolve();
    return handleWrite(
      () =>
        fetchWithAdminAuth(`/api/v1/oncall/schedules/${selectedId}/overrides`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userRef: overrideUser,
            startsAt: new Date(overrideStart).toISOString(),
            endsAt: new Date(overrideEnd).toISOString(),
            reason: overrideReason || undefined,
          }),
        }),
      'Override created.'
    ).then(() => {
      setOverrideUser('');
      setOverrideStart('');
      setOverrideEnd('');
      setOverrideReason('');
    });
  }

  function deleteSchedule(id: number) {
    return handleWrite(
      () => fetchWithAdminAuth(`/api/v1/oncall/schedules/${id}`, { method: 'DELETE' }),
      'Schedule deleted.'
    ).then(() => {
      if (selectedId === id) setSelectedId(null);
      setCurrent(null);
    });
  }

  const selected = schedules.find((s) => s.id === selectedId) ?? null;

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-6xl space-y-6 p-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-medium">
              <PhoneCall className={ICON_CARD} /> On-call Rotations
            </h1>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
              Round-robin on-call schedules with PTO / swap overrides. Alerts routed to an
              &quot;oncall_schedule&quot; channel page whoever is on call at fire time.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="password"
              placeholder="Admin token"
              value={adminToken}
              onChange={(e) => setAdminTokenInput(e.target.value)}
              onBlur={() => adminToken && setAdminToken(adminToken)}
              className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 text-sm"
            />
            <button
              onClick={() => setShowCreate((v) => !v)}
              className="flex items-center gap-1 rounded-card bg-[var(--accent-blue)] px-3 py-1.5 text-sm text-white"
            >
              <Plus className="h-4 w-4" /> New schedule
            </button>
            <button
              onClick={loadSchedules}
              className="rounded-card border border-[var(--border-subtle)] p-1.5"
              title="Refresh"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-card border border-[var(--critical)]/40 bg-[var(--critical)]/10 p-3 text-sm text-[var(--critical)]">
            <AlertTriangle className="h-4 w-4" /> {error}
          </div>
        )}
        {notice && (
          <div className="rounded-card border border-[var(--success)]/40 bg-[var(--success)]/10 p-3 text-sm text-[var(--success)]">
            {notice}
          </div>
        )}

        {showCreate && (
          <div className="space-y-3 rounded-card border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
            <h2 className="font-medium">Create schedule</h2>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <input
                placeholder="Name (e.g. primary-rotation)"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
              />
              <input
                placeholder="Time zone (IANA, e.g. America/New_York)"
                value={timeZone}
                onChange={(e) => setTimeZone(e.target.value)}
                className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
              />
              <div className="flex gap-2">
                <select
                  value={rotationType}
                  onChange={(e) => setRotationType(e.target.value as typeof rotationType)}
                  className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                >
                  <option value="daily">daily</option>
                  <option value="weekly">weekly</option>
                  <option value="custom">custom</option>
                </select>
                {rotationType === 'custom' && (
                  <input
                    type="number"
                    min={1}
                    value={intervalDays}
                    onChange={(e) => setIntervalDays(e.target.value)}
                    className="w-20 rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                    title="Handoff interval (days)"
                  />
                )}
              </div>
              <input
                placeholder="Participants, comma-separated (alice, bob, carol)"
                value={participants}
                onChange={(e) => setParticipants(e.target.value)}
                className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm md:col-span-2"
              />
              <input
                type="datetime-local"
                value={startAt}
                onChange={(e) => setStartAt(e.target.value)}
                className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                title="Rotation start (defaults to now)"
              />
            </div>
            <button
              onClick={() => void createSchedule()}
              disabled={!name.trim() || !participants.trim() || !getAdminToken()}
              className="rounded-card bg-[var(--accent-blue)] px-3 py-1.5 text-sm text-white disabled:opacity-50"
            >
              Create
            </button>
          </div>
        )}

        {loading ? (
          <p className="text-sm text-[var(--text-secondary)]">Loading schedules…</p>
        ) : schedules.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-card border border-[var(--border-subtle)] p-10 text-[var(--text-secondary)]">
            <CalendarClock className={ICON_EMPTY} />
            <p>No on-call schedules yet. Create one to start routing alerts to a rotation.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Schedule list */}
            <div className="space-y-2">
              {schedules.map((schedule) => (
                <button
                  key={schedule.id}
                  onClick={() => setSelectedId(schedule.id)}
                  className={`w-full rounded-card border p-3 text-left ${
                    schedule.id === selectedId
                      ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/5'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{schedule.name}</span>
                    <span className="flex items-center gap-2">
                      {current && schedule.id === selectedId && current.current.participant && (
                        <span className="flex items-center gap-1 rounded-card bg-[var(--success)]/15 px-2 py-0.5 text-xs text-[var(--success)]">
                          <UserCheck className="h-3 w-3" />
                          {current.current.participant.user}
                          {current.current.source === 'override' && ' (override)'}
                        </span>
                      )}
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          void deleteSchedule(schedule.id);
                        }}
                        onKeyDown={(e) => e.key === 'Enter' && deleteSchedule(schedule.id)}
                        className="rounded-card p-1 text-[var(--text-secondary)] hover:text-[var(--critical)]"
                        title="Delete schedule"
                      >
                        <Trash2 className="h-4 w-4" />
                      </span>
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 text-xs text-[var(--text-secondary)]">
                    <span className="flex items-center gap-1">
                      <Globe className="h-3 w-3" /> {schedule.timeZone}
                    </span>
                    {schedule.layers.map((layer) => (
                      <span key={layer.layerIndex}>
                        L{layer.layerIndex}: {rotationLabel(layer)} ·{' '}
                        {layer.participants.map((p) => p.user).join(' → ')}
                      </span>
                    ))}
                  </div>
                </button>
              ))}
            </div>

            {/* Timeline + overrides */}
            {selected && current && (
              <div className="space-y-4">
                <div className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
                  <h2 className="flex items-center gap-2 font-medium">
                    <Clock className="h-4 w-4" /> Current &amp; upcoming — {selected.name}
                  </h2>
                  <p className="mt-1 text-sm">
                    On call now:{' '}
                    <strong>{current.current.participant?.user ?? 'nobody'}</strong>
                    {current.current.source === 'override' && current.current.override && (
                      <span className="text-[var(--text-secondary)]">
                        {' '}
                        (override{current.current.override.reason
                          ? `: ${current.current.override.reason}`
                          : ''})
                      </span>
                    )}
                    {current.current.nextHandoffAt && (
                      <span className="text-[var(--text-secondary)]">
                        {' '}
                        · next handoff {formatDateTime(current.current.nextHandoffAt)}
                      </span>
                    )}
                  </p>
                  <ul className="mt-3 space-y-1">
                    {current.upcoming.map((shift, i) => (
                      <li
                        key={`${shift.startsAt}-${i}`}
                        className={`flex justify-between rounded-card px-2 py-1 text-sm ${
                          i === 0 ? 'bg-[var(--accent-blue)]/10 font-medium' : ''
                        }`}
                      >
                        <span>
                          {shift.participant.user}
                          {shift.overriddenBy && (
                            <span className="ml-1 text-xs text-[var(--warning)]">(override)</span>
                          )}
                        </span>
                        <span className="text-[var(--text-secondary)]">
                          {formatDateTime(shift.startsAt)} → {formatDateTime(shift.endsAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-3 rounded-card border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
                  <h2 className="font-medium">Add override (PTO / swap)</h2>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <input
                      placeholder="Covering user (e.g. carol)"
                      value={overrideUser}
                      onChange={(e) => setOverrideUser(e.target.value)}
                      className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                    />
                    <input
                      placeholder="Reason (optional)"
                      value={overrideReason}
                      onChange={(e) => setOverrideReason(e.target.value)}
                      className="rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                    />
                    <label className="text-xs text-[var(--text-secondary)]">
                      Starts
                      <input
                        type="datetime-local"
                        value={overrideStart}
                        onChange={(e) => setOverrideStart(e.target.value)}
                        className="mt-1 w-full rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                      />
                    </label>
                    <label className="text-xs text-[var(--text-secondary)]">
                      Ends
                      <input
                        type="datetime-local"
                        value={overrideEnd}
                        onChange={(e) => setOverrideEnd(e.target.value)}
                        className="mt-1 w-full rounded-card border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 text-sm"
                      />
                    </label>
                  </div>
                  <button
                    onClick={() => void createOverride()}
                    disabled={!overrideUser.trim() || !overrideStart || !overrideEnd}
                    className="rounded-card bg-[var(--accent-blue)] px-3 py-1.5 text-sm text-white disabled:opacity-50"
                  >
                    Add override
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
