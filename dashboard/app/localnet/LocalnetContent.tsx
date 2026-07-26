'use client';

import { useCallback, useEffect, useState } from 'react';
import { Network, Terminal } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import LocalnetSummaryTiles from '@/components/localnet/LocalnetSummaryTiles';
import LocalnetNodeTable from '@/components/localnet/LocalnetNodeTable';
import ClientDiversity from '@/components/stats/ClientDiversity';
import type { LocalnetStatusPayload } from '@/components/localnet/types';
import { LoadingState } from '@/components/ui/LoadingState';
import { ICON_CARD } from '@/lib/design-tokens';

const POLL_INTERVAL_MS = 3000;

/**
 * /localnet page content — polls /api/localnet/status every 3s and renders
 * the local test network (ItWorksinMyLocal) as a live dashboard.
 */
export default function LocalnetContent() {
  const [data, setData] = useState<LocalnetStatusPayload | null>(null);
  const [error, setError] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const poll = useCallback(async () => {
    try {
      const res = await fetch('/api/localnet/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as LocalnetStatusPayload;
      setData(payload);
      setError(false);
      setLastUpdated(new Date());
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [poll]);

  const allDown = data != null && data.nodes.length > 0 && data.nodes.every(n => n.status === 'DOWN');
  const live = data != null && !error;

  return (
    <DashboardLayout>
      <div className="p-4 sm:p-6 space-y-5 max-w-[1600px] mx-auto tracking-[-0.15px]">

        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Network className={`${ICON_CARD} text-[var(--accent-blue)]`} aria-hidden="true" />
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Local Network</h1>
            <span
              role="status"
              aria-label={live ? 'Live polling active' : 'Disconnected — retrying'}
              title={live ? 'Live' : 'Disconnected'}
              className={`inline-block w-2 h-2 rounded-full ${
                live ? 'bg-[var(--success)] animate-pulse' : 'bg-[var(--critical)]'
              }`}
            />
          </div>
          <span aria-live="polite" className="text-xs text-[var(--text-secondary)]">
            {lastUpdated
              ? `Updated ${lastUpdated.toLocaleTimeString()}`
              : error
                ? 'Connection failed — retrying…'
                : 'Waiting for first update…'}
          </span>
        </div>

        <p className="text-sm text-[var(--text-secondary)]">
          Live view of a local XDC test network started with{' '}
          <code className="font-mono text-xs">ItWorksinMyLocal</code> — 4 sealers, a mixed
          follower and the multi-client join.sh fleet, probed directly over localhost JSON-RPC.
        </p>

        {!data ? (
          <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl py-8">
            <LoadingState variant="spinner" />
            <p className="text-center text-sm text-[var(--text-tertiary)] -mt-4 pb-4">
              {error ? 'Status endpoint unreachable — retrying…' : 'Probing local nodes…'}
            </p>
          </div>
        ) : allDown ? (
          /* Empty state — no local network detected */
          <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-6 sm:p-8">
            <div className="flex items-center gap-2.5 mb-3">
              <Terminal className={`${ICON_CARD} text-[var(--warning)]`} aria-hidden="true" />
              <h2 className="text-base font-medium text-[var(--text-primary)]">
                No local network detected
              </h2>
            </div>
            <p className="text-sm text-[var(--text-secondary)] mb-4">
              None of the 12 well-known localhost RPC ports are answering. Start a local test
              network with ItWorksinMyLocal:
            </p>
            <pre className="bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl p-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto mb-2">
              cd ItWorksinMyLocal && ./setup.sh --new 4 --localStats --chainid 5151
            </pre>
            <pre className="bg-[var(--bg-input)] border border-[var(--border-input)] rounded-xl p-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto">
              ./join.sh --client all --localStats --genesis genesis/genesis.json --ip &lt;your-ip&gt;
            </pre>
            <p className="text-xs text-[var(--text-tertiary)] mt-4">
              This page keeps polling every 3s and will light up as soon as the sealers come online.
            </p>
          </div>
        ) : (
          <>
            {/* Summary tiles */}
            <LocalnetSummaryTiles data={data} />

            {/* Client diversity across the live fleet (DOWN nodes excluded) */}
            <ClientDiversity
              entries={data.nodes
                .filter(n => n.status !== 'DOWN')
                .map(n => ({ clientType: n.client, clientVersion: n.clientVersion }))}
              context={data.localChainId != null ? `Chain ${data.localChainId}` : null}
            />

            {/* Node table */}
            <div className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl overflow-hidden">
              <LocalnetNodeTable nodes={data.nodes} tip={data.tip} />
            </div>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
