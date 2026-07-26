'use client';

import { useState, useCallback } from 'react';
import {
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Activity,
  AlertTriangle,
  ShieldAlert,
  Bell,
  RotateCcw,
  PauseCircle,
  type LucideIcon,
} from 'lucide-react';
import { EmptyState } from '@/components/ui';

type TimelineKind = 'heartbeat' | 'stall' | 'incident' | 'alert' | 'restart';
type TimelineSeverity = 'critical' | 'warning' | 'info';

interface TimelineEvent {
  id: string;
  kind: TimelineKind;
  timestamp: string;
  severity: TimelineSeverity;
  title: string;
  details?: Record<string, unknown>;
}

const KIND_META: Record<TimelineKind, { label: string; icon: LucideIcon; color: string }> = {
  heartbeat: { label: 'Heartbeat', icon: Activity, color: 'var(--accent-blue)' },
  stall:     { label: 'Stall',     icon: PauseCircle, color: 'var(--warning)' },
  incident:  { label: 'Incident',  icon: ShieldAlert, color: 'var(--critical)' },
  alert:     { label: 'Alert',     icon: Bell, color: 'var(--warning)' },
  restart:   { label: 'Restart',   icon: RotateCcw, color: 'var(--purple)' },
};

const ALL_KINDS: TimelineKind[] = ['heartbeat', 'stall', 'incident', 'alert', 'restart'];

function formatTimeAgo(timestamp: string): string {
  const diff = Date.now() - new Date(timestamp).getTime();
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d ago`;
  if (hours > 0) return `${hours}h ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return `${seconds}s ago`;
}

function dotColor(severity: TimelineSeverity): string {
  if (severity === 'critical') return 'bg-[var(--critical)]';
  if (severity === 'warning') return 'bg-[var(--warning)]';
  return 'bg-[var(--accent-blue)]';
}

export default function NodeTimeline({ nodeId }: { nodeId: string }) {
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [kinds, setKinds] = useState<TimelineKind[]>(ALL_KINDS);

  const fetchTimeline = useCallback(async (kindFilter: TimelineKind[]) => {
    if (!nodeId || nodeId === 'undefined' || kindFilter.length === 0) {
      setEvents([]);
      setLoaded(true);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/v1/nodes/${nodeId}/timeline?kinds=${kindFilter.join(',')}&limit=200`,
        { cache: 'no-store' }
      );
      if (res.ok) {
        const data = await res.json();
        setEvents(data.events ?? []);
      } else {
        setError('Failed to load timeline');
      }
    } catch (err) {
      console.error('[NodeTimeline] fetch error:', err);
      setError('Failed to load timeline');
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [nodeId]);

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    // Lazy load: only hit the API the first time the section is opened.
    if (next && !loaded) fetchTimeline(kinds);
  };

  const toggleKind = (kind: TimelineKind) => {
    const next = kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind];
    setKinds(next);
    fetchTimeline(next);
  };

  return (
    <div className="card-xdc">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)]">
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">Unified Timeline</h2>
            <p className="text-xs text-[var(--text-muted)]">
              Heartbeats, stalls, incidents, alerts &amp; restarts — last 24h
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {expanded && (
            <button
              onClick={() => fetchTimeline(kinds)}
              className="p-1.5 hover:bg-white/10 rounded-lg text-[var(--text-muted)] hover:text-white transition-colors"
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button
            onClick={toggleExpanded}
            className="p-1.5 hover:bg-white/10 rounded-lg text-[var(--text-muted)] hover:text-white transition-colors"
            aria-expanded={expanded}
            aria-controls="node-timeline-body"
            aria-label={expanded ? 'Collapse unified timeline' : 'Expand unified timeline'}
          >
            {expanded ? <ChevronUp className="w-4 h-4" aria-hidden="true" /> : <ChevronDown className="w-4 h-4" aria-hidden="true" />}
          </button>
        </div>
      </div>

      {expanded && (
        <div id="node-timeline-body">
          {/* Kind filter chips */}
          <div className="flex flex-wrap gap-2 mb-4">
            {ALL_KINDS.map((kind) => {
              const meta = KIND_META[kind];
              const active = kinds.includes(kind);
              const Icon = meta.icon;
              return (
                <button
                  key={kind}
                  onClick={() => toggleKind(kind)}
                  aria-pressed={active}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-xs transition-colors ${
                    active ? 'bg-white/10 text-[var(--text-primary)]' : 'bg-white/5 text-[var(--text-muted)] hover:bg-white/10'
                  }`}
                >
                  <Icon className="w-3 h-3" style={{ color: active ? meta.color : undefined }} />
                  {meta.label}
                </button>
              );
            })}
          </div>

          {loading && !loaded ? (
            <div className="flex items-center justify-center py-8 text-[var(--text-muted)]">
              <RefreshCw className="w-5 h-5 animate-spin mr-2" />
              Loading timeline…
            </div>
          ) : error ? (
            <div className="flex flex-col items-center py-8 text-center">
              <AlertTriangle className="w-8 h-8 text-[var(--critical)] mb-2" />
              <p className="text-sm text-[var(--text-muted)]">{error}</p>
            </div>
          ) : events.length === 0 ? (
            <EmptyState
              icon={<Activity className="w-10 h-10 text-[var(--text-muted)]" />}
              title="No timeline events"
              description="No heartbeats, stalls, incidents, alerts or restarts recorded for this node in the selected window."
            />
          ) : (
            <div className="relative max-h-[480px] overflow-y-auto">
              {/* Timeline line */}
              <div className="absolute left-4 top-0 bottom-0 w-px bg-white/10" />

              <div className="space-y-3 pl-10">
                {events.map((event) => {
                  const meta = KIND_META[event.kind] ?? KIND_META.heartbeat;
                  const Icon = meta.icon;
                  return (
                    <div key={event.id} className="relative">
                      {/* Timeline dot */}
                      <div
                        className={`absolute -left-[26px] top-2 w-2.5 h-2.5 rounded-full border-2 border-[#0F172A] ${dotColor(event.severity)} ${
                          event.severity !== 'info' ? 'animate-pulse' : ''
                        }`}
                      />

                      <div className="bg-white/5 rounded-lg px-4 py-3 border border-white/5 hover:border-white/10 transition-colors">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded border"
                            style={{ color: meta.color, borderColor: `color-mix(in srgb, ${meta.color} 30%, transparent)` }}
                          >
                            <Icon className="w-3 h-3" />
                            {meta.label}
                          </span>
                          {/* event.title comes from operator-controlled DB strings — rendered as text only */}
                          <span className="text-sm text-[var(--text-primary)]">{event.title}</span>
                          <span
                            className="ml-auto text-xs text-[var(--text-muted)]"
                            title={new Date(event.timestamp).toLocaleString()}
                          >
                            {formatTimeAgo(event.timestamp)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
