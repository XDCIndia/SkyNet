'use client';

import { useEffect, useState } from 'react';

/**
 * Network-wide broadcast banner (EPIC #499).
 *
 * Polls GET /api/v1/broadcasts/active every 60s and renders each active
 * broadcast as a dismissible banner. Dismissals persist per broadcast id in
 * localStorage so a dismissed notice stays hidden across pages/sessions but
 * a new broadcast always shows. Fetch failures degrade to "no banner" — a
 * broken API must never break the dashboard shell.
 */

interface ActiveBroadcast {
  id: number;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  link: string | null;
}

const POLL_INTERVAL_MS = 60_000;
const DISMISS_KEY = 'skynet.dismissedBroadcasts';

function getDismissedIds(): number[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(DISMISS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((v): v is number => typeof v === 'number')
      : [];
  } catch {
    return [];
  }
}

function dismissId(id: number): void {
  try {
    const ids = getDismissedIds();
    if (!ids.includes(id)) {
      // Cap the list so long-lived browsers don't grow it unboundedly.
      window.localStorage.setItem(DISMISS_KEY, JSON.stringify([...ids, id].slice(-100)));
    }
  } catch {
    // localStorage unavailable (private mode) — dismissal is session-only.
  }
}

const SEVERITY_STYLE: Record<ActiveBroadcast['severity'], { color: string; label: string }> = {
  critical: { color: 'var(--critical)', label: 'Critical' },
  warning: { color: 'var(--warning)', label: 'Warning' },
  info: { color: 'var(--accent-blue)', label: 'Notice' },
};

export default function BroadcastBanner() {
  const [broadcasts, setBroadcasts] = useState<ActiveBroadcast[]>([]);
  const [dismissed, setDismissed] = useState<number[]>([]);

  useEffect(() => {
    setDismissed(getDismissedIds());

    let cancelled = false;
    async function load() {
      try {
        const res = await fetch('/api/v1/broadcasts/active');
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && Array.isArray(json.data)) {
          setBroadcasts(json.data);
        }
      } catch {
        // Network/API failure — keep whatever we already show.
      }
    }

    load();
    const timer = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const visible = broadcasts.filter((b) => !dismissed.includes(b.id));
  if (visible.length === 0) return null;

  return (
    <div className="space-y-2 mb-4" role="region" aria-label="Network announcements">
      {visible.map((b) => {
        const style = SEVERITY_STYLE[b.severity] ?? SEVERITY_STYLE.info;
        return (
          <div
            key={b.id}
            className="flex items-start gap-3 rounded-xl border px-4 py-3 bg-[var(--bg-card)]"
            style={{ borderColor: style.color, borderLeftWidth: '4px' }}
          >
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-[var(--text-primary)]">
                <span className="mr-2 uppercase text-xs" style={{ color: style.color }}>
                  {style.label}
                </span>
                {b.title}
              </p>
              <p className="text-sm text-[var(--text-secondary)] whitespace-pre-wrap break-words">
                {b.body}
              </p>
              {b.link && (
                <a
                  href={b.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm underline text-[var(--accent-blue-light)]"
                >
                  Details
                </a>
              )}
            </div>
            <button
              type="button"
              aria-label={`Dismiss announcement: ${b.title}`}
              className="shrink-0 px-2 py-1 rounded-xl text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              onClick={() => {
                dismissId(b.id);
                setDismissed((prev) => [...prev, b.id]);
              }}
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}
