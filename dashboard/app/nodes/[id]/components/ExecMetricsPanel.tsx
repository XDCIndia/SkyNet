'use client';

/**
 * ExecMetricsPanel — #1174
 * Block-processing performance (Mgas/s, execution ms) sampled from the node's
 * client logs by the agent. Hidden when the agent ships no samples.
 */

import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { Sparkline } from '@/components/charts/Sparkline';
import { ICON_CARD } from '@/lib/design-tokens';

export interface Percentiles {
  client: string;
  samples: number;
  nodes: number;
  mgas_p50: number | null;
  mgas_p95: number | null;
  exec_ms_p50: number | null;
  exec_ms_p95: number | null;
}
interface SeriesRow {
  mgas_per_sec: number | null;
}

const f = (v: number | null) => (v === null || v === undefined ? '—' : Number(v).toFixed(1));

export function ExecTable({ title, rows }: { title: string; rows: Percentiles[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="mb-3">
      <h3 className="text-xs uppercase tracking-wider text-[var(--text-muted)] font-medium mb-2">{title}</h3>
      <table className="w-full text-sm" aria-label={title}>
        <thead>
          <tr className="text-xs text-[var(--text-tertiary)] text-left">
            <th className="font-medium py-1">Client</th>
            <th className="font-medium py-1">Mgas/s p50</th>
            <th className="font-medium py-1">Mgas/s p95</th>
            <th className="font-medium py-1">Exec ms p50</th>
            <th className="font-medium py-1">Exec ms p95</th>
            <th className="font-medium py-1">Samples</th>
          </tr>
        </thead>
        <tbody className="font-mono-nums">
          {rows.map((r) => (
            <tr key={r.client} className="border-t border-[var(--border-subtle)]">
              <td className="py-1">{r.client}</td>
              <td>{f(r.mgas_p50)}</td>
              <td>{f(r.mgas_p95)}</td>
              <td>{f(r.exec_ms_p50)}</td>
              <td>{f(r.exec_ms_p95)}</td>
              <td>{r.samples}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ExecMetricsPanel({ nodeId }: { nodeId: string }) {
  const [node, setNode] = useState<Percentiles[]>([]);
  const [fleet, setFleet] = useState<Percentiles[]>([]);
  const [series, setSeries] = useState<number[]>([]);

  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/v1/nodes/${nodeId}/exec-metrics?hours=24`, { cache: 'no-store', signal: ctrl.signal });
        if (!res.ok) return;
        const json = await res.json();
        setNode(json?.data?.node ?? []);
        setFleet(json?.data?.fleet ?? []);
        setSeries(
          ((json?.data?.series ?? []) as SeriesRow[])
            .map((r) => r.mgas_per_sec)
            .filter((v): v is number => typeof v === 'number')
        );
      } catch {
        /* optional panel: stay hidden */
      }
    })();
    return () => ctrl.abort();
  }, [nodeId]);

  if (node.length === 0) return null;

  return (
    <section aria-label="Block processing performance" className="card-xdc">
      <div className="flex items-center gap-3 mb-3">
        <Gauge className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
        <h2 className="text-base font-medium">Block processing (24h)</h2>
      </div>
      <ExecTable title="This node" rows={node} />
      <ExecTable title="Fleet, same client" rows={fleet.filter((r) => node.some((n) => n.client === r.client))} />
      {series.length > 1 && (
        <div>
          <h3 className="text-xs uppercase tracking-wider text-[var(--text-muted)] font-medium mb-1">Mgas/s samples</h3>
          <Sparkline data={series} width={240} height={36} />
        </div>
      )}
    </section>
  );
}
