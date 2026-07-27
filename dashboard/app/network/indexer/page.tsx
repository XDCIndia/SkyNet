'use client';

import { useCallback, useEffect, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { Activity, RefreshCw, AlertTriangle, Database, FileCode2 } from 'lucide-react';

/**
 * /network/indexer — XDC chain-data indexer lag/health (issue #679).
 *
 * Three panels:
 *   1. Per-chain indexer status — cursor, chain tip, lag and last error
 *      (GET /api/v1/chain/indexer/status).
 *   2. Registered decode contracts (XDCValidator, WXDC, …).
 *   3. Recent decoded events (GET /api/v1/chain/events).
 */

interface ChainStatus {
  chainId: number;
  status: string;
  lastIndexedBlock: number;
  lastIndexedHash: string | null;
  chainTip: number | null;
  lag: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  lastRunAt: string | null;
  updatedAt: string;
}

interface IndexedContractRow {
  id: number;
  chainId: number;
  address: string;
  name: string;
  isActive: boolean;
  events: { name: string; signature: string }[];
}

interface DecodedArg {
  name: string;
  type: string;
  value: string;
}

interface ChainEventRow {
  chainId: number;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  address: string;
  eventName: string;
  decoded: { name: string; signature: string; args: DecodedArg[] } | null;
  indexedAt: string;
}

interface StatusResponse {
  success: boolean;
  data?: {
    storageReady: boolean;
    chains: ChainStatus[];
    contracts: IndexedContractRow[];
  };
  error?: string;
}

interface EventsResponse {
  success: boolean;
  data?: { storageReady: boolean; count: number; events: ChainEventRow[] };
  error?: string;
}

const CHAIN_LABEL: Record<number, string> = { 50: 'XDC Mainnet', 51: 'Apothem' };

const STATUS_BADGE: Record<string, string> = {
  ok: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
  indexing: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
  errored: 'border-red-500/40 bg-red-500/10 text-red-500',
  idle: 'border-slate-500/40 bg-slate-500/10 text-slate-500',
};

function fmtBlock(n: number | null): string {
  if (n === null || n < 0) return '—';
  return n.toLocaleString();
}

function shortHash(hash: string | null): string {
  if (!hash) return '—';
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export default function ChainIndexerPage() {
  const [chains, setChains] = useState<ChainStatus[]>([]);
  const [contracts, setContracts] = useState<IndexedContractRow[]>([]);
  const [events, setEvents] = useState<ChainEventRow[]>([]);
  const [storageReady, setStorageReady] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statusRes, eventsRes] = await Promise.all([
        fetch('/api/v1/chain/indexer/status', { cache: 'no-store' }),
        fetch('/api/v1/chain/events?limit=25', { cache: 'no-store' }),
      ]);
      const statusBody: StatusResponse = await statusRes.json();
      if (!statusRes.ok || !statusBody.success || !statusBody.data) {
        throw new Error(statusBody.error ?? `Status request failed (${statusRes.status})`);
      }
      setStorageReady(statusBody.data.storageReady);
      setChains(statusBody.data.chains);
      setContracts(statusBody.data.contracts);

      const eventsBody: EventsResponse = await eventsRes.json();
      if (eventsRes.ok && eventsBody.success && eventsBody.data) {
        setEvents(eventsBody.data.events);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const interval = setInterval(load, 30000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <header className="flex items-center gap-3">
          <Database className="h-6 w-6 text-[var(--text-primary)]" aria-hidden="true" />
          <div className="flex-1">
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Chain Indexer</h1>
            <p className="text-xs text-[var(--text-tertiary)]">
              XDC blocks/transactions/logs indexing with ABI-decoded event APIs
            </p>
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="flex items-center gap-1 rounded-md border border-[var(--border-color)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </header>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-500"
          >
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {error}
          </div>
        )}

        {!storageReady && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
            Indexer storage is not initialised yet — apply migration 199 (npm run db:migrate).
          </div>
        )}

        <section aria-label="Indexer status per chain">
          <h2 className="mb-2 text-sm font-medium text-[var(--text-primary)]">Indexer status</h2>
          {chains.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">
              No indexer state yet — the ChainIndexer job writes its first cursor within a minute of boot.
            </p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {chains.map((chain) => (
                <div
                  key={chain.chainId}
                  className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-secondary)] p-4"
                >
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-sm font-medium text-[var(--text-primary)]">
                      {CHAIN_LABEL[chain.chainId] ?? `Chain ${chain.chainId}`}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${STATUS_BADGE[chain.status] ?? STATUS_BADGE.idle}`}
                    >
                      {chain.status}
                    </span>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    <dt className="text-[var(--text-tertiary)]">Chain tip</dt>
                    <dd className="text-right font-mono text-[var(--text-secondary)]">
                      {fmtBlock(chain.chainTip)}
                    </dd>
                    <dt className="text-[var(--text-tertiary)]">Indexed block</dt>
                    <dd className="text-right font-mono text-[var(--text-secondary)]">
                      {fmtBlock(chain.lastIndexedBlock)}
                    </dd>
                    <dt className="text-[var(--text-tertiary)]">Lag</dt>
                    <dd
                      className={`text-right font-mono ${
                        chain.lag !== null && chain.lag > 100
                          ? 'text-amber-500'
                          : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {chain.lag !== null ? `${chain.lag.toLocaleString()} blocks` : '—'}
                    </dd>
                    <dt className="text-[var(--text-tertiary)]">Cursor hash</dt>
                    <dd className="text-right font-mono text-[var(--text-secondary)]">
                      {shortHash(chain.lastIndexedHash)}
                    </dd>
                  </dl>
                  {chain.lastError && (
                    <p className="mt-2 truncate text-xs text-red-500" title={chain.lastError}>
                      {chain.lastError}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section aria-label="Registered decode contracts">
          <h2 className="mb-2 text-sm font-medium text-[var(--text-primary)]">
            Registered contracts
          </h2>
          {contracts.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">No contracts registered.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[var(--border-color)]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-secondary)] text-[var(--text-tertiary)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Contract</th>
                    <th className="px-3 py-2 font-medium">Chain</th>
                    <th className="px-3 py-2 font-medium">Address</th>
                    <th className="px-3 py-2 font-medium">Events decoded</th>
                  </tr>
                </thead>
                <tbody>
                  {contracts.map((c) => (
                    <tr key={c.id} className="border-t border-[var(--border-color)]">
                      <td className="px-3 py-2 text-[var(--text-primary)]">{c.name}</td>
                      <td className="px-3 py-2 text-[var(--text-secondary)]">
                        {CHAIN_LABEL[c.chainId] ?? c.chainId}
                      </td>
                      <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                        {c.address}
                      </td>
                      <td className="px-3 py-2 text-[var(--text-secondary)]">
                        {c.events.map((e) => e.name).join(', ') || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section aria-label="Recent decoded events">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
            <FileCode2 className="h-4 w-4" aria-hidden="true" />
            Recent decoded events
          </h2>
          {events.length === 0 ? (
            <p className="text-xs text-[var(--text-tertiary)]">
              No decoded events yet — the indexer stores events as it follows the chain tip.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[var(--border-color)]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--bg-secondary)] text-[var(--text-tertiary)]">
                  <tr>
                    <th className="px-3 py-2 font-medium">Block</th>
                    <th className="px-3 py-2 font-medium">Event</th>
                    <th className="px-3 py-2 font-medium">Contract</th>
                    <th className="px-3 py-2 font-medium">Tx</th>
                    <th className="px-3 py-2 font-medium">Arguments</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e) => (
                    <tr
                      key={`${e.chainId}-${e.txHash}-${e.logIndex}`}
                      className="border-t border-[var(--border-color)]"
                    >
                      <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                        {e.blockNumber.toLocaleString()}
                      </td>
                      <td className="px-3 py-2 text-[var(--text-primary)]">{e.eventName}</td>
                      <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                        {shortHash(e.address)}
                      </td>
                      <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">
                        {shortHash(e.txHash)}
                      </td>
                      <td className="max-w-md truncate px-3 py-2 font-mono text-[var(--text-tertiary)]">
                        {e.decoded
                          ? e.decoded.args.map((a) => `${a.name}=${a.value}`).join(' ')
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </DashboardLayout>
  );
}
