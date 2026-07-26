'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { Signal, RefreshCw } from 'lucide-react';
import { ErrorDisplay } from './ErrorDisplay';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';
import { ICON_CARD } from '@/lib/design-tokens';

/**
 * PropagationHeatmap — issue #750.
 *
 * Per-node block-seal-to-import latency, rendered as a nodes × recent-blocks
 * grid backed by /api/v1/network/propagation (skynet.block_propagation,
 * migration 136). Cell colour buckets match the network page's semantics
 * (success / accent / warning / critical by delay); the tooltip carries the
 * exact ms value.
 */

interface PropagationNode {
  id: string;
  name: string;
  cells: (number | null)[];
  coverage: number;
  avgMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

interface PropagationData {
  storageReady: boolean;
  chainId: number;
  blocks: number[];
  nodes: PropagationNode[];
  summary: {
    nodeCount: number;
    blockCount: number;
    avgMs: number | null;
    p95Ms: number | null;
  };
}

const REFRESH_INTERVAL = 10_000;

// Delay buckets (ms). XDC block time is ~2s — anything above one full block
// interval means the node imported the block a full slot late.
const BUCKETS = [
  { max: 500, color: 'var(--success)', label: '<0.5s' },
  { max: 1500, color: 'var(--accent-blue)', label: '<1.5s' },
  { max: 3000, color: 'var(--warning)', label: '<3s' },
  { max: Infinity, color: 'var(--critical)', label: '≥3s' },
];

function bucketColor(ms: number): string {
  for (const b of BUCKETS) {
    if (ms < b.max) return b.color;
  }
  return 'var(--critical)';
}

function formatMs(ms: number | null): string {
  if (ms === null) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export default function PropagationHeatmap({ chainId = 50, blocks = 25 }: { chainId?: number; blocks?: number }) {
  const [data, setData] = useState<PropagationData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiErrorState | null>(null);

  const load = useCallback(async () => {
    try {
      const json = await fetchJson<{ success?: boolean; data?: PropagationData }>(
        `/api/v1/network/propagation?chainId=${chainId}&blocks=${blocks}`
      );
      if (json?.success && json.data) {
        setData(json.data);
        setError(null);
      } else {
        setError({ message: 'Propagation data temporarily unavailable.', code: 'NO_DATA', retryable: true });
      }
    } catch (err) {
      setError(errorStateFromException(err));
    } finally {
      setLoading(false);
    }
  }, [chainId, blocks]);

  useEffect(() => {
    load();
    const intervalId = setInterval(load, REFRESH_INTERVAL);
    return () => clearInterval(intervalId);
  }, [load]);

  return (
    <div className="card-xdc overflow-hidden">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Signal className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Block Propagation</h3>
        </div>
        <div className="flex items-center gap-3">
          {data?.summary.avgMs != null && (
            <span className="text-xs text-[var(--text-muted)]">
              avg <span className="font-mono-nums text-[var(--text-primary)]">{formatMs(data.summary.avgMs)}</span>
              {data.summary.p95Ms != null && (
                <>
                  {' · p95 '}
                  <span className="font-mono-nums text-[var(--text-primary)]">{formatMs(data.summary.p95Ms)}</span>
                </>
              )}
            </span>
          )}
          <button
            onClick={load}
            className="p-1.5 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
            title="Refresh"
            aria-label="Refresh propagation heatmap"
          >
            <RefreshCw className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          </button>
        </div>
      </div>

      {data && !data.storageReady && (
        <p className="text-xs text-[var(--warning)] mb-3">
          Propagation storage not initialized yet — apply migration 136 to start collecting data.
        </p>
      )}

      {loading ? (
        <div className="h-32 bg-[var(--bg-hover)] rounded-xl animate-pulse"></div>
      ) : error || !data ? (
        <ErrorDisplay
          error={error ?? 'Propagation data temporarily unavailable.'}
          compact
          onRetry={load}
          hint="Retrying automatically."
        />
      ) : data.nodes.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">
          No propagation samples yet — rows appear as fleet nodes report new blocks.
        </p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <div
              className="inline-grid gap-[3px] items-center"
              style={{
                gridTemplateColumns: `minmax(120px, 180px) repeat(${data.blocks.length}, 14px)`,
              }}
            >
              {data.nodes.map((node) => (
                <React.Fragment key={node.id}>
                  <span
                    className="text-xs text-[var(--text-primary)] truncate pr-2"
                    title={`${node.name} · avg ${formatMs(node.avgMs)} over ${node.coverage} blocks`}
                  >
                    {node.name}
                  </span>
                  {node.cells.map((ms, i) => {
                    const blockNumber = data.blocks[i] ?? 0;
                    return (
                      <span
                        key={blockNumber}
                        className="w-[14px] h-[14px] rounded-full"
                        style={{
                          backgroundColor: ms === null ? 'var(--bg-hover)' : bucketColor(ms),
                          opacity: ms === null ? 0.5 : 0.9,
                        }}
                        title={
                          ms === null
                            ? `${node.name} · block #${blockNumber.toLocaleString()} · no sample`
                            : `${node.name} · block #${blockNumber.toLocaleString()} · ${formatMs(ms)} seal→import`
                        }
                      />
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mt-3">
            <span className="font-mono-nums">
              #{data.blocks[data.blocks.length - 1]?.toLocaleString()} – #{data.blocks[0]?.toLocaleString()}
              <span className="ml-1">(newest &larr;)</span>
            </span>
            <div className="flex items-center gap-3">
              {BUCKETS.map((b) => (
                <span key={b.label} className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: b.color }}></span>
                  {b.label}
                </span>
              ))}
              <span className="flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-[var(--bg-hover)]"></span> no sample
              </span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
