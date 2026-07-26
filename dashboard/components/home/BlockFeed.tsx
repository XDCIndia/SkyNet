'use client';

import React, { useEffect, useRef, useState } from 'react';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';

// #96: real-time block feed — last 10 blocks rendered as a terminal-style log.
// Backed by /api/v1/network/stats (server-side 5s cache + in-flight dedup),
// polled every 10s so the feed feels live without hammering the RPC.

const POLL_INTERVAL_MS = 10_000;
const FEED_LENGTH = 10;

interface FeedBlock {
  number: number;
  hash: string;
  txCount: number;
  gasUsed: number;
  gasLimit: number;
  time: string;
  miner: string;
  minerName: string | null;
}

function shortHash(hash: string): string {
  if (!hash || hash.length < 18) return hash || '—';
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

function formatGas(gasUsed: number): string {
  if (gasUsed >= 1_000_000) return `${(gasUsed / 1_000_000).toFixed(2)}M`;
  if (gasUsed >= 1_000) return `${(gasUsed / 1_000).toFixed(1)}k`;
  return `${gasUsed}`;
}

export default function BlockFeed() {
  const [blocks, setBlocks] = useState<FeedBlock[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiErrorState | null>(null);
  // Number of the block at the top of the previous render — used to flash the
  // newest row when a fresh block arrives.
  const prevTopRef = useRef<number | null>(null);
  const [freshBlock, setFreshBlock] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        // fetchJson classifies network/auth/timeout/server failures so the
        // feed can say *why* it stalled instead of spinning forever (#160).
        const data = await fetchJson<{ lastBlocks?: FeedBlock[] }>('/api/v1/network/stats');
        if (cancelled) return;
        const feed: FeedBlock[] = Array.isArray(data.lastBlocks)
          ? data.lastBlocks.slice(0, FEED_LENGTH)
          : [];
        const top = feed[0]?.number ?? null;
        if (top !== null && prevTopRef.current !== null && top !== prevTopRef.current) {
          setFreshBlock(top);
        }
        if (top !== null) prevTopRef.current = top;
        setBlocks(feed);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(errorStateFromException(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    load();
    const intervalId = setInterval(load, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, []);

  return (
    <div className="rounded-xl border border-[var(--border-card-new)] bg-[var(--deep)] overflow-hidden">
      {/* Terminal chrome */}
      <div className="flex items-center gap-2 px-4 py-2.5 border-b border-[var(--border-subtle-new)]">
        <span className="flex gap-1.5" aria-hidden="true">
          <span className="w-2.5 h-2.5 rounded-full bg-[var(--critical)]/60" />
          <span className="w-2.5 h-2.5 rounded-full bg-[var(--warning)]/60" />
          <span className="w-2.5 h-2.5 rounded-full bg-[var(--success)]/60" />
        </span>
        <span
          className="text-xs text-[var(--text-tertiary)] ml-2"
          style={{ fontFamily: 'var(--font-jetbrains-mono)' }}
        >
          <span className="text-[var(--success)]">$</span> xdc blocks --tail {FEED_LENGTH}
        </span>
        <span className="relative flex h-2 w-2 ml-auto">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-75" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--success)]" />
        </span>
      </div>

      {/* Log body */}
      <div
        className="px-4 py-3 space-y-1.5 text-xs max-h-[320px] overflow-y-auto scrollbar-thin"
        style={{ fontFamily: 'var(--font-jetbrains-mono)' }}
        aria-live="polite"
      >
        {loading ? (
          Array.from({ length: FEED_LENGTH }, (_, i) => (
            <div key={i} className="skeleton h-4" style={{ width: `${88 - i * 3}%` }} />
          ))
        ) : blocks.length === 0 ? (
          <p className="text-[var(--text-tertiary)] py-2">
            {error
              ? `// ${error.message} Retrying automatically.`
              : '// waiting for blocks…'}
          </p>
        ) : (
          blocks.map((block) => {
            const isFresh = block.number === freshBlock;
            return (
              <div
                key={block.number}
                className={`flex items-center gap-3 whitespace-nowrap ${isFresh ? 'animate-fade-in' : ''}`}
              >
                <span className={isFresh ? 'text-[var(--success)]' : 'text-[var(--text-dimmed)]'}>
                  {isFresh ? '▸' : ' '}#{block.number.toLocaleString()}
                </span>
                <span className="text-[var(--accent-blue-light)]">{shortHash(block.hash)}</span>
                <span className="text-[var(--text-secondary)]">{block.txCount} txs</span>
                <span className="text-[var(--text-tertiary)]">gas {formatGas(block.gasUsed)}</span>
                <span
                  className={`truncate ${block.minerName ? 'text-[var(--accent-blue-light)]' : 'text-[var(--text-tertiary)]'}`}
                  title={block.minerName ? `${block.minerName} — ${block.miner}` : block.miner}
                >
                  {block.minerName || block.miner}
                </span>
                <span className="ml-auto text-[var(--text-dimmed)]">{block.time}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
