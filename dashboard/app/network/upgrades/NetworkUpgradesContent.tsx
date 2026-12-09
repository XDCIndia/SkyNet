'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { GitBranch } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchJson } from '@/lib/api-client';
import { PqChip } from '@/components/PqStatus';
import { PQ_CHAIN_IDS } from '@/lib/pq-declarations';
import { ICON_CARD } from '@/lib/design-tokens';
import {
  NETWORK_UPGRADES,
  getNetworkSchedule,
  upgradeStatus,
  type UpgradeStatus,
} from '@/lib/network-upgrades';

const DEFAULT_BLOCK_MS = 2_000; // XDPoS period on every listed network

interface ChainTip {
  lastBlockNumber: number | null;
  historicalPeriodMs: number | null;
}

export function formatEta(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `~${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `~${h} h` : `~${Math.round(h / 24)} days`;
}

function StatusBadge({ status, block, tip, blockMs }: {
  status: UpgradeStatus; block: number | null; tip: number | null; blockMs: number;
}) {
  if (status === 'active') {
    return <span className="text-xs text-[var(--success)]">Active</span>;
  }
  if (status === 'scheduled' && block !== null && tip !== null) {
    const left = block - tip;
    return (
      <span className="text-xs text-[var(--warning)]">
        In {left.toLocaleString()} blocks ({formatEta(left * blockMs)})
      </span>
    );
  }
  if (status === 'unknown') {
    return <span className="text-xs text-[var(--text-muted)]">Scheduled (tip unknown)</span>;
  }
  return <span className="text-xs text-[var(--text-muted)]">Not scheduled</span>;
}

export default function NetworkUpgradesContent({ initialChainId }: { initialChainId?: number }) {
  const [chainId, setChainId] = useState<number>(
    initialChainId && getNetworkSchedule(initialChainId) ? initialChainId : 50
  );
  const schedule = getNetworkSchedule(chainId)!;
  const [tip, setTip] = useState<ChainTip | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      fetchJson<{ success?: boolean; data?: ChainTip }>(`/api/v1/stats/chain-tip?chainId=${chainId}`)
        .then((json) => { if (!cancelled && json?.success && json.data) setTip(json.data); })
        .catch(() => { /* tip stays unknown; the schedule still renders */ });
    };
    setTip(null);
    poll();
    const id = setInterval(poll, 12_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [chainId]);

  const selectNetwork = (id: number) => {
    setChainId(id);
    window.history.replaceState(null, '', `/network/upgrades?net=${id}`);
    window.dispatchEvent(new Event('skynet:network-change'));
  };

  const tipBlock = tip?.lastBlockNumber ?? null;
  const blockMs = tip?.historicalPeriodMs ?? DEFAULT_BLOCK_MS;
  const rows = [...schedule.upgrades].sort(
    (a, b) => (a.block ?? Infinity) - (b.block ?? Infinity)
  );
  const active = rows.filter((u) => upgradeStatus(u.block, tipBlock) === 'active');
  const latest = active[active.length - 1];

  return (
    <DashboardLayout>
      <div className="mb-6">
        <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-3">
          <GitBranch className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          Network Upgrades
        </h1>
        <p className="text-sm text-[var(--text-muted)] mt-1">
          Hard forks applied on each XDC network. XDC activates every fork by block number.
        </p>
      </div>

      <div className="flex flex-wrap gap-2 mb-6" role="tablist" aria-label="Network">
        {[...NETWORK_UPGRADES, ...(schedule.isDefault ? [schedule] : [])].map((n) => (
          <button
            key={n.chainId}
            role="tab"
            aria-selected={n.chainId === chainId}
            onClick={() => selectNetwork(n.chainId)}
            className={`px-3 py-1.5 rounded-xl text-sm border transition-colors ${
              n.chainId === chainId
                ? 'bg-[var(--bg-hover)] border-[var(--accent-blue)] text-[var(--text-primary)]'
                : 'border-[var(--border-input)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {n.label} <span className="text-xs opacity-70">({n.chainId})</span>
          </button>
        ))}
      </div>

      <div className="card-xdc overflow-hidden mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4 text-xs text-[var(--text-muted)]">
          <span>
            {schedule.isDefault && (
              <span className="mr-2 px-2 py-0.5 rounded-full border border-[var(--border-input)]" title="No hand-checked schedule for this chain; the genesis file decides the real heights">
                default profile
              </span>
            )}
            Chain tip:{' '}
            <span className="text-[var(--text-primary)]">
              {tipBlock !== null ? tipBlock.toLocaleString() : 'unknown'}
            </span>
            {latest && (
              <>
                {' · '}Latest active:{' '}
                <span className="text-[var(--text-primary)]">
                  {latest.name}{latest.alias ? ` (${latest.alias})` : ''}
                </span>
              </>
            )}
          </span>
          <Link href={`/stats?net=${chainId}`} className="text-[var(--accent-blue)] hover:underline">
            Live stats for this network →
          </Link>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[var(--text-muted)] border-b border-[var(--border-input)]">
                <th className="py-2 pr-4 font-medium">Upgrade</th>
                <th className="py-2 pr-4 font-medium">Type</th>
                <th className="py-2 pr-4 font-medium text-right">Activation block</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 font-medium">Notes</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.name} className="border-b border-[var(--border-input)] last:border-0">
                  <td className="py-2 pr-4 text-[var(--text-primary)]">
                    {u.name}
                    {u.alias && <span className="ml-1 text-[var(--text-muted)]">({u.alias})</span>}
                    {u.pq && <span className="ml-2 px-1.5 py-0.5 rounded-xl border border-[var(--accent-blue)] text-[var(--accent-blue)]">PQ</span>}
                    {u.pq && PQ_CHAIN_IDS.includes(chainId) && <span className="ml-2"><PqChip chainId={chainId} /></span>}
                  </td>
                  <td className="py-2 pr-4 text-[var(--text-muted)]">
                    {u.kind === 'ethereum' ? 'Ethereum' : 'XDC'}
                  </td>
                  <td className="py-2 pr-4 text-right font-mono text-[var(--text-primary)]">
                    {u.block !== null ? u.block.toLocaleString() : '—'}
                  </td>
                  <td className="py-2 pr-4">
                    <StatusBadge
                      status={upgradeStatus(u.block, tipBlock)}
                      block={u.block}
                      tip={tipBlock}
                      blockMs={blockMs}
                    />
                  </td>
                  <td className="py-2 text-[var(--text-muted)]">{u.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <p className="text-xs text-[var(--text-muted)]">
        Source: XDCIndia/go-ethereum <code>params/config.go</code> and{' '}
        <code>consensus/XDPoS/network_constants.go</code>; net2030 from its genesis (go-ethereum #1656).
      </p>
    </DashboardLayout>
  );
}

