'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Activity, Boxes, CalendarClock, Home, ShieldCheck } from 'lucide-react';

type Key = 'chain' | 'upgrades' | 'blocks' | 'pq' | 'metrics';

/** Grafana page for the chain, discovered server-side (lib/live-metrics.ts); null until/unless it exists. */
function useLiveMetricsUrl(chainId: number) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true; setUrl(null);
    fetch(`/api/v1/chain/live-metrics?chainId=${chainId}`).then(r => (r.ok ? r.json() : null)).then(j => live && setUrl(j?.data?.url ?? null)).catch(() => {});
    return () => { live = false; };
  }, [chainId]);
  return url;
}

// Same look as the Observatory Focus / Share / Pause buttons, but usable outside .xdc-observatory.
const btn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 34, padding: '7px 11px', borderRadius: 7, fontSize: 12, fontWeight: 500,
  whiteSpace: 'nowrap', textDecoration: 'none', border: '1px solid var(--obs-line, var(--border-subtle, rgba(127,127,127,.35)))',
  background: 'var(--obs-surface, var(--bg-card, transparent))', color: 'var(--obs-text, var(--text-primary, inherit))',
};

/** Per-chain navigation buttons: chain page, fork schedule, blocks, PQ progress, live metrics (Grafana). */
export function NetworkLinks({ chainId, omit = [] }: { chainId: number; omit?: Key[] }) {
  const metrics = useLiveMetricsUrl(chainId);
  const items: [Key, string, string, React.ReactNode][] = [
    ['chain', `/?net=${chainId}`, 'Network overview', <Home key="i" size={14} />],
    ['upgrades', `/network/upgrades?net=${chainId}`, 'Fork schedule', <CalendarClock key="i" size={14} />],
    ['blocks', `/network/blocks?net=${chainId}`, 'Blocks', <Boxes key="i" size={14} />],
    ['pq', `/network/pq-progress?net=${chainId}`, 'PQ progress', <ShieldCheck key="i" size={14} />],
  ];
  return <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
    {items.filter(([k]) => !omit.includes(k)).map(([k, href, text, icon]) =>
      <Link key={k} href={href} prefetch={false} style={btn}>{icon}{text}</Link>)}
    {metrics && !omit.includes('metrics') &&
      <a href={metrics} target="_blank" rel="noopener noreferrer" style={btn} title="Grafana live metrics for this network">
        <Activity size={14} />Live metrics<ArrowUpRight size={12} /></a>}
  </span>;
}
