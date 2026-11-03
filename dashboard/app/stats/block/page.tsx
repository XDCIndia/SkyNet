'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { getChainConfig } from '@/lib/chains';
import { workspaceHref } from '@/lib/workspace-navigation';

interface BlockData {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  parentTimestamp: number | null;
  gap: number | null;
  txCount: number;
  gasUsed: number | null;
  gasLimit: number | null;
  miner: string | null;
  derivedTps: number | null;
  txHashes: string[];
  txTotal: number;
  offset: number;
  limit: number;
}

interface TxReceipt {
  status: 'ok' | 'failed';
  gasUsed: number | null;
  blockNumber: number | null;
  transactionIndex: number | null;
}

interface TxDetail {
  tx: {
    hash: string;
    from: string | null;
    to: string | null;
    value: string | null;
    nonce: number | null;
    gas: number | null;
    gasPrice: string | null;
  };
  receipt: TxReceipt | null;
}

function fmt(n: number, decimals = 1): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function TxRow({ chainId, hash }: { chainId: number; hash: string }) {
  const [detail, setDetail] = useState<TxDetail | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);

  const expand = useCallback(() => {
    if (expanded) { setExpanded(false); return; }
    setExpanded(true);
    if (detail) return;
    setLoading(true);
    fetch(`/api/v1/chain/tx?chainId=${chainId}&hash=${hash}`)
      .then(r => r.json())
      .then(res => { if (res.success) setDetail(res.data); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [chainId, hash, detail, expanded]);

  const statusColor = detail?.receipt?.status === 'ok'
    ? 'text-[var(--success)]'
    : detail?.receipt?.status === 'failed'
    ? 'text-[var(--critical)]'
    : 'text-[var(--text-secondary)]';

  return (
    <li className="border-b border-[var(--border-subtle)] last:border-0">
      <button
        type="button"
        onClick={expand}
        className="w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-[var(--bg-hover)] transition-colors"
        aria-expanded={expanded}
        aria-label={`Transaction ${hash}, click to ${expanded ? 'collapse' : 'expand'} receipt`}
      >
        <span className="font-mono text-xs text-[var(--text-secondary)] truncate flex-1">{hash}</span>
        {detail?.receipt && (
          <span className={`text-xs font-medium shrink-0 ${statusColor}`}>
            {detail.receipt.status.toUpperCase()}
          </span>
        )}
        <span className="text-[var(--text-secondary)] text-xs shrink-0">{expanded ? '▲' : '▼'}</span>
      </button>
      {expanded && (
        <div className="px-3 pb-3 text-xs space-y-1 text-[var(--text-secondary)]">
          {loading && <p>Loading receipt…</p>}
          {!loading && !detail && <p>Receipt unavailable.</p>}
          {detail && (
            <>
              <p><span className="text-[var(--text-primary)]">From:</span> {detail.tx.from ?? '—'}</p>
              <p><span className="text-[var(--text-primary)]">To:</span> {detail.tx.to ?? '—'}</p>
              {detail.receipt && (
                <>
                  <p>
                    <span className="text-[var(--text-primary)]">Status:</span>{' '}
                    <span className={statusColor}>{detail.receipt.status.toUpperCase()}</span>
                  </p>
                  <p><span className="text-[var(--text-primary)]">Gas used:</span> {detail.receipt.gasUsed?.toLocaleString() ?? '—'}</p>
                  <p><span className="text-[var(--text-primary)]">Tx index:</span> {detail.receipt.transactionIndex ?? '—'}</p>
                </>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
}

function BlockPageInner() {
  const params = useSearchParams();
  const chainId = Number(params.get('net') ?? '0');
  const blockNumber = Number(params.get('n') ?? '-1');
  const [offset, setOffset] = useState(0);
  const limit = 100;

  const [data, setData] = useState<BlockData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const cfg = chainId > 0 ? getChainConfig(chainId) : null;
  // cfg is used for future chain-name display; suppress unused warning via void
  void cfg;

  useEffect(() => {
    if (chainId <= 0 || blockNumber < 0) { setError('Invalid parameters.'); setLoading(false); return; }
    setLoading(true);
    setData(null);
    setError(null);
    fetch(`/api/v1/chain/block?chainId=${chainId}&number=${blockNumber}&offset=${offset}&limit=${limit}`)
      .then(r => r.json())
      .then(res => {
        if (!res.success) throw new Error(res.error ?? 'request failed');
        setData(res.data);
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [chainId, blockNumber, offset]);

  if (loading) {
    return <p className="text-[var(--text-secondary)] text-sm py-8 text-center">Loading block {blockNumber.toLocaleString()}…</p>;
  }
  if (error) {
    return <p className="text-[var(--critical)] text-sm py-8 text-center">{error}</p>;
  }
  if (!data) return null;

  const tsDate = new Date(data.timestamp * 1000).toISOString();
  const totalPages = Math.ceil(data.txTotal / limit);
  const currentPage = Math.floor(offset / limit);

  return (
    <div className="space-y-4">
      {/* Block header */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] p-4 space-y-3">
        <h2 className="text-sm font-medium text-[var(--text-primary)]">Block Facts</h2>
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2 text-sm">
          <dt className="text-[var(--text-secondary)]">Number</dt>
          <dd className="font-mono text-[var(--text-primary)]">#{data.number.toLocaleString()}</dd>

          <dt className="text-[var(--text-secondary)]">Timestamp</dt>
          <dd className="font-mono text-[var(--text-primary)] text-xs">{tsDate}</dd>

          <dt className="text-[var(--text-secondary)]">Miner</dt>
          <dd className="font-mono text-[var(--text-primary)] text-xs truncate">{data.miner ?? '—'}</dd>

          <dt className="text-[var(--text-secondary)]">Gas used</dt>
          <dd className="font-mono text-[var(--text-primary)]">
            {data.gasUsed != null ? data.gasUsed.toLocaleString() : '—'}
            {data.gasLimit != null && data.gasUsed != null
              ? ` / ${data.gasLimit.toLocaleString()} (${((data.gasUsed / data.gasLimit) * 100).toFixed(1)}%)`
              : ''}
          </dd>
        </dl>
      </section>

      {/* TPS formula */}
      {data.gap != null && (
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] p-4 space-y-2">
          <h2 className="text-sm font-medium text-[var(--text-primary)]">TPS</h2>
          <p className="text-sm text-[var(--text-secondary)]">
            {data.txCount.toLocaleString()} txs ÷ {data.gap} s ={' '}
            <span className="font-mono text-[var(--accent-blue)] font-medium">
              {data.derivedTps != null ? fmt(data.derivedTps) : '—'} TPS
            </span>
          </p>
        </section>
      )}

      {/* Tx list */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface)] overflow-hidden">
        <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <h2 className="text-sm font-medium text-[var(--text-primary)]">
            Transactions ({data.txTotal.toLocaleString()})
          </h2>
          {totalPages > 1 && (
            <span className="text-xs text-[var(--text-secondary)]">
              Page {currentPage + 1} / {totalPages}
            </span>
          )}
        </div>
        {data.txHashes.length === 0 ? (
          <p className="px-4 py-3 text-sm text-[var(--text-secondary)]">No transactions in this block.</p>
        ) : (
          <ul>
            {data.txHashes.map(h => (
              <TxRow key={h} chainId={chainId} hash={h} />
            ))}
          </ul>
        )}
        {totalPages > 1 && (
          <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex gap-2">
            <button
              type="button"
              disabled={currentPage === 0}
              onClick={() => setOffset(Math.max(0, offset - limit))}
              className="text-xs px-3 py-1 rounded-xl border border-[var(--border-subtle)] disabled:opacity-40 hover:bg-[var(--bg-hover)] transition-colors"
              aria-label="Previous page of transactions"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={currentPage >= totalPages - 1}
              onClick={() => setOffset(offset + limit)}
              className="text-xs px-3 py-1 rounded-xl border border-[var(--border-subtle)] disabled:opacity-40 hover:bg-[var(--bg-hover)] transition-colors"
              aria-label="Next page of transactions"
            >
              Next
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

function StatsBackLink() {
  const params = useSearchParams();
  return <Link href={workspaceHref('/stats', params.toString())} className="hover:text-[var(--accent-blue)] transition-colors">← Stats</Link>;
}

export default function BlockPage() {
  return (
    <div className="max-w-4xl mx-auto px-4 py-6 space-y-4">
      <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
        <Suspense fallback={<Link href="/stats">← Stats</Link>}><StatsBackLink /></Suspense>
      </div>
      <Suspense fallback={<p className="text-[var(--text-secondary)] text-sm py-8 text-center">Loading…</p>}>
        <BlockPageInner />
      </Suspense>
    </div>
  );
}

