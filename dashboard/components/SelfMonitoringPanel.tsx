'use client';

/**
 * Self-Monitoring Panel — Issue #690
 *
 * "Who watches the watcher": meta-observability for SkyNet itself. Shows
 * ingestor lag (last block ingested + pipeline lag), WebSocket queue depth,
 * collector DB write latency, and collector error rates, sourced from
 * GET /api/v1/self-monitoring (skynet.self_metrics, migration 143).
 * Polls every 30s and degrades gracefully when the migration or the first
 * collector/ws-server samples have not landed yet.
 */

import React, { useEffect, useState } from 'react';
import { HeartPulse } from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

type ComponentStatus = 'up' | 'degraded' | 'down' | 'unknown';

interface SelfMonitoringData {
  storageReady: boolean;
  ingestor: {
    lastBlockIngested: number | null;
    lastIngestAt: string | null;
    lagSeconds: number | null;
    status: ComponentStatus;
  };
  collector: {
    lastCycleAt: string | null;
    lastCycleMs: number | null;
    dbWriteLatencyMs: number | null;
    nodesCollected: number | null;
    nodesFailed: number | null;
    cyclesTotal: number;
    errorsTotal: number;
    errorRate: number | null;
    status: ComponentStatus;
  };
  websocket: {
    queueDepthBytes: number | null;
    clients: number | null;
    sampledAt: string | null;
    status: ComponentStatus;
  };
  rpcEndpointsReady: boolean;
  rpcEndpoints: Array<{
    endpoint: string;
    total: number;
    ok: number;
    avgLatencyMs: number | null;
    lastOk: boolean | null;
  }>;
  timestamp: string;
}

const POLL_INTERVAL_MS = 30_000;

function statusColor(status: ComponentStatus): string {
  switch (status) {
    case 'up': return 'var(--success)';
    case 'degraded': return 'var(--warning)';
    case 'down': return 'var(--critical)';
    default: return 'var(--text-muted)';
  }
}

function statusLabel(status: ComponentStatus): string {
  return status === 'unknown' ? 'no data' : status;
}

function formatLag(seconds: number | null): string {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatMs(ms: number | null): string {
  if (ms === null) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

function MetricCard(props: {
  title: string;
  status: ComponentStatus;
  value: string;
  valueLabel: string;
  lines: Array<[string, string]>;
}) {
  const color = statusColor(props.status);
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] p-4">
      <div className="flex items-center justify-between mb-2">
        <span className="text-sm font-medium text-[var(--text-primary)]">{props.title}</span>
        <span
          className="text-xs font-medium px-2 py-0.5 rounded-full"
          style={{ color, backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)` }}
        >
          {statusLabel(props.status)}
        </span>
      </div>
      <p className="text-2xl font-medium font-mono-nums mb-1" style={{ color }}>
        {props.value}
      </p>
      <p className="text-xs text-[var(--text-muted)] mb-3">{props.valueLabel}</p>
      <dl className="space-y-1">
        {props.lines.map(([label, val]) => (
          <div key={label} className="flex items-center justify-between">
            <dt className="text-xs text-[var(--text-muted)]">{label}</dt>
            <dd className="text-xs font-medium text-[var(--text-primary)] font-mono-nums">{val}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function SelfMonitoringPanel() {
  const [data, setData] = useState<SelfMonitoringData | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch('/api/v1/self-monitoring', { cache: 'no-store' });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.success && json.data) {
          setData(json.data);
        }
      } catch {
        // Supplementary — keep last known state on failure
      }
    };
    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  if (!data) return null;

  const { ingestor, collector, websocket } = data;

  return (
    <div className="card-xdc overflow-hidden mb-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <HeartPulse className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">SkyNet Self-Monitoring</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">Who watches the watcher</span>
      </div>

      {!data.storageReady && (
        <p className="text-xs text-[var(--warning)] mb-3">
          Self-monitoring storage not initialized yet — apply migration 143 and let the
          collector / ws-server publish their first samples.
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <MetricCard
          title="Ingestor"
          status={ingestor.status}
          value={formatLag(ingestor.lagSeconds)}
          valueLabel="pipeline lag"
          lines={[
            ['last block ingested', ingestor.lastBlockIngested != null ? ingestor.lastBlockIngested.toLocaleString() : '—'],
            ['last ingest', ingestor.lastIngestAt ? new Date(ingestor.lastIngestAt).toLocaleTimeString() : '—'],
          ]}
        />
        <MetricCard
          title="WebSocket server"
          status={websocket.status}
          value={formatBytes(websocket.queueDepthBytes)}
          valueLabel="broadcast queue depth"
          lines={[
            ['connected clients', websocket.clients != null ? String(websocket.clients) : '—'],
            ['sampled', websocket.sampledAt ? new Date(websocket.sampledAt).toLocaleTimeString() : '—'],
          ]}
        />
        <MetricCard
          title="Collector"
          status={collector.status}
          value={formatMs(collector.dbWriteLatencyMs)}
          valueLabel="DB write latency (max/cycle)"
          lines={[
            ['last cycle', formatMs(collector.lastCycleMs)],
            ['nodes ok / failed', `${collector.nodesCollected ?? '—'} / ${collector.nodesFailed ?? '—'}`],
            ['errors total', String(collector.errorsTotal)],
            ['error rate', collector.errorRate != null ? `${(collector.errorRate * 100).toFixed(1)}% / cycle` : '—'],
          ]}
        />
      </div>

      {data.rpcEndpoints.length > 0 && (
        <div className="mt-4">
          <p className="text-xs text-[var(--text-muted)] mb-2">RPC endpoint probes (last 15 min)</p>
          <div className="space-y-1">
            {data.rpcEndpoints.map((ep) => {
              const epStatus: ComponentStatus = ep.lastOk === null ? 'unknown' : ep.lastOk ? 'up' : 'down';
              const color = statusColor(epStatus);
              return (
                <div key={ep.endpoint} className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-muted)] break-all mr-2">{ep.endpoint}</span>
                  <span className="flex items-center gap-3 shrink-0">
                    <span className="text-[var(--text-primary)] font-mono-nums">
                      {ep.ok}/{ep.total} ok{ep.avgLatencyMs != null ? ` · ${ep.avgLatencyMs} ms` : ''}
                    </span>
                    <span
                      className="font-medium px-2 py-0.5 rounded-full"
                      style={{ color, backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)` }}
                    >
                      {statusLabel(epStatus)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
