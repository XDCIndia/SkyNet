'use client';

import { Pause, Play, Square } from 'lucide-react';

interface TimelineMarker {
  ts: number;
  type: 'alert' | 'incident' | 'command';
}

interface StatusSegment {
  start: number;
  end: number;
  status: 'healthy' | 'degraded' | 'critical';
}

interface ReplayTimelineProps {
  min: number;
  max: number;
  current: number;
  isPlaying: boolean;
  speed: number;
  markers?: TimelineMarker[];
  statusSegments?: StatusSegment[];
  onScrub: (ts: number) => void;
  onPlay: () => void;
  onPause: () => void;
  onStop: () => void;
  onSpeedChange: (speed: number) => void;
}

const SPEED_OPTIONS = [1, 2, 5, 10];

const MARKER_COLOR: Record<TimelineMarker['type'], string> = {
  alert: 'var(--warning)',
  incident: 'var(--critical)',
  command: 'var(--accent-blue)',
};

const STATUS_COLOR: Record<StatusSegment['status'], string> = {
  healthy: 'var(--success)',
  degraded: 'var(--warning)',
  critical: 'var(--critical)',
};

export function ReplayTimeline({
  min,
  max,
  current,
  isPlaying,
  speed,
  markers = [],
  statusSegments = [],
  onScrub,
  onPlay,
  onPause,
  onStop,
  onSpeedChange,
}: ReplayTimelineProps) {
  const range = max - min || 1;
  const progress = ((current - min) / range) * 100;

  return (
    <div className="card-xdc p-4 mt-4">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between text-xs text-[var(--text-muted)] font-mono-nums">
          <span>{new Date(min).toLocaleString()}</span>
          <span className="text-[var(--accent-blue)] font-semibold">{new Date(current).toLocaleString()}</span>
          <span>{new Date(max).toLocaleString()}</span>
        </div>

        <div className="relative h-8 flex items-center">
          <div className="absolute inset-x-0 h-2 rounded-full bg-[var(--bg-input)] overflow-hidden">
            {statusSegments.map((seg, i) => {
              const left = Math.min(Math.max(((seg.start - min) / range) * 100, 0), 100);
              const right = Math.min(Math.max(((seg.end - min) / range) * 100, 0), 100);
              const width = Math.max(right - left, 0);
              return (
                <div
                  key={i}
                  className="absolute top-0 bottom-0 opacity-40"
                  style={{
                    left: `${left}%`,
                    width: `${width}%`,
                    background: STATUS_COLOR[seg.status],
                  }}
                />
              );
            })}
            <div
              className="h-full bg-gradient-to-r from-[var(--accent-blue)] to-[var(--success)] transition-all duration-100 ease-linear"
              style={{ width: `${progress}%` }}
            />
          </div>

          {markers.map((m, i) => {
            const pct = Math.min(Math.max(((m.ts - min) / range) * 100, 0), 100);
            return (
              <div
                key={i}
                className="absolute top-1/2 -translate-y-1/2 w-1.5 h-1.5 rounded-full shadow-[0_0_6px] transition-transform hover:scale-150"
                style={{
                  left: `${pct}%`,
                  background: MARKER_COLOR[m.type],
                  boxShadow: `0 0 6px ${MARKER_COLOR[m.type]}`,
                }}
                title={`${m.type} at ${new Date(m.ts).toLocaleTimeString()}`}
              />
            );
          })}

          <input
            type="range"
            min={min}
            max={max}
            value={current}
            onChange={(e) => onScrub(Number(e.target.value))}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            aria-label="Replay timeline scrubber"
          />
        </div>

        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-2">
            {isPlaying ? (
              <button
                type="button"
                onClick={onPause}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent-blue)] text-white text-sm font-semibold hover:opacity-90 transition-opacity"
              >
                <Pause className="w-4 h-4" /> Pause
              </button>
            ) : (
              <button
                type="button"
                onClick={onPlay}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--accent-blue)] text-white text-sm font-semibold hover:opacity-90 transition-opacity"
              >
                <Play className="w-4 h-4" /> Play
              </button>
            )}
            <button
              type="button"
              onClick={onStop}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-secondary)] text-sm font-semibold hover:bg-[var(--bg-hover)] transition-colors"
            >
              <Square className="w-4 h-4" /> Stop
            </button>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs text-[var(--text-muted)] uppercase tracking-wider font-semibold">Speed</span>
            <div className="flex rounded-nav overflow-hidden border border-[var(--border-input)]">
              {SPEED_OPTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => onSpeedChange(s)}
                  className={`px-2.5 py-1 text-xs font-semibold transition-colors ${
                    speed === s
                      ? 'bg-[var(--accent-blue)] text-white'
                      : 'bg-[var(--bg-input)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {s}x
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
