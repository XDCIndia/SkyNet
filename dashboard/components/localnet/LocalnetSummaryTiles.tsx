'use client';

import { Blocks, Fingerprint, Server, RefreshCw } from 'lucide-react';
import type { LocalnetStatusPayload } from './types';

export const NETWORK_LABELS: Record<number, string> = {
  50: 'XDC Mainnet',
  51: 'XDC Apothem',
  5151: 'XDC Devnet',
};

export function networkLabel(chainId: number): string {
  return NETWORK_LABELS[chainId] ?? `Network ${chainId}`;
}

export interface LocalnetSummaryTilesProps {
  data: LocalnetStatusPayload;
}

/**
 * Summary tiles for /localnet — Network Tip, Chain ID, Nodes Up, Syncing.
 */
export default function LocalnetSummaryTiles({ data }: LocalnetSummaryTilesProps) {
  const total = data.nodes.length;
  const up = data.nodes.filter(n => n.status !== 'DOWN').length;
  const syncing = data.nodes.filter(n => n.status === 'SYNCING').length;

  const tiles = [
    {
      label: 'Network Tip',
      value: data.tip != null ? data.tip.toLocaleString() : '—',
      icon: <Blocks className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Chain ID',
      value: data.localChainId != null ? String(data.localChainId) : '—',
      sub: data.localChainId != null ? networkLabel(data.localChainId) : null,
      icon: <Fingerprint className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Nodes Up',
      value: `${up}/${total}`,
      icon: <Server className="w-5 h-5" aria-hidden="true" />,
    },
    {
      label: 'Syncing',
      value: String(syncing),
      icon: <RefreshCw className="w-5 h-5" aria-hidden="true" />,
    },
  ];

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {tiles.map(({ label, value, sub, icon }) => (
        <div
          key={label}
          className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-2xl p-4"
        >
          <div className="flex items-center gap-2 mb-2 text-[var(--text-secondary)]">
            {icon}
            <span className="text-[12px]">{label}</span>
          </div>
          <div className="text-[24px] font-medium tabular-nums text-[var(--text-primary)]">
            {value}
          </div>
          {sub && <div className="text-[12px] text-[var(--text-tertiary)] mt-0.5">{sub}</div>}
        </div>
      ))}
    </div>
  );
}
