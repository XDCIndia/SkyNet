'use client';

import { Activity } from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';

export type NodeTier = 'synced' | 'syncing' | 'behind' | 'offline';

interface NodeTierCardProps {
  name: string;
  clientType: string;
  blockHeight: number;
  peers: number;
  syncPercent: number;
  tier: NodeTier;
  scoreGrade?: string;
  onClick?: () => void;
}

const TIER_STYLES: Record<
  NodeTier,
  {
    label: string;
    gradient: string;
    border: string;
    glow: string;
    topBar: string;
    text: string;
    badgeBg: string;
  }
> = {
  synced: {
    label: 'synced',
    gradient: 'linear-gradient(145deg, color-mix(in srgb, var(--tier-synced) 10%, transparent), color-mix(in srgb, var(--tier-synced) 3%, transparent))',
    border: 'color-mix(in srgb, var(--tier-synced) 40%, transparent)',
    glow: '0 0 32px color-mix(in srgb, var(--tier-synced) 15%, transparent)',
    topBar: 'linear-gradient(90deg, var(--tier-synced), var(--tier-synced-dark))',
    text: 'var(--tier-synced)',
    badgeBg: 'color-mix(in srgb, var(--tier-synced) 12%, transparent)',
  },
  syncing: {
    label: 'syncing',
    gradient: 'linear-gradient(145deg, color-mix(in srgb, var(--tier-syncing) 10%, transparent), color-mix(in srgb, var(--tier-syncing) 3%, transparent))',
    border: 'color-mix(in srgb, var(--tier-syncing) 40%, transparent)',
    glow: '0 0 24px color-mix(in srgb, var(--tier-syncing) 12%, transparent)',
    topBar: 'linear-gradient(90deg, var(--tier-syncing), var(--tier-syncing-dark))',
    text: 'var(--tier-syncing)',
    badgeBg: 'color-mix(in srgb, var(--tier-syncing) 12%, transparent)',
  },
  behind: {
    label: 'behind',
    gradient: 'linear-gradient(145deg, color-mix(in srgb, var(--tier-behind) 8%, transparent), color-mix(in srgb, var(--tier-behind) 2%, transparent))',
    border: 'color-mix(in srgb, var(--tier-behind) 35%, transparent)',
    glow: 'none',
    topBar: 'linear-gradient(90deg, var(--tier-behind), var(--tier-behind-dark))',
    text: 'var(--tier-behind)',
    badgeBg: 'color-mix(in srgb, var(--tier-behind) 12%, transparent)',
  },
  offline: {
    label: 'offline',
    gradient: 'linear-gradient(145deg, color-mix(in srgb, var(--tier-offline) 8%, transparent), color-mix(in srgb, var(--tier-offline) 2%, transparent))',
    border: 'color-mix(in srgb, var(--tier-offline) 30%, transparent)',
    glow: 'none',
    topBar: 'linear-gradient(90deg, var(--tier-offline), var(--tier-offline-dark))',
    text: 'var(--tier-offline)',
    badgeBg: 'color-mix(in srgb, var(--tier-offline) 12%, transparent)',
  },
};

function getClientBadge(clientType: string): { icon: string; label: string; colorVar: string } {
  const normalized = clientType.toLowerCase();
  if (normalized === 'gp5' || normalized.includes('geth') || normalized === 'xdc') {
    return { icon: '🔹', label: normalized === 'xdc' ? 'XDC' : 'GP5', colorVar: 'var(--accent-blue)' };
  }
  if (normalized.includes('erigon')) return { icon: '🟠', label: 'Erigon', colorVar: 'var(--warning)' };
  if (normalized.includes('nethermind') || normalized === 'nm') return { icon: '🟣', label: 'NM', colorVar: 'var(--purple)' };
  if (normalized.includes('reth')) return { icon: '🟢', label: 'Reth', colorVar: 'var(--success)' };
  return { icon: '⚪', label: clientType.charAt(0).toUpperCase() + clientType.slice(1), colorVar: 'var(--text-secondary)' };
}

function formatBlockHeight(height: number): string {
  return height > 0 ? height.toLocaleString() : '—';
}

/**
 * Pricing-card style node tier card (Issue #81).
 *
 * Renders a node as a tiered card with featured glow treatment for synced
 * nodes, progress indicator for syncing nodes, and muted treatment for
 * behind/offline nodes.
 */
export default function NodeTierCard({
  name,
  clientType,
  blockHeight,
  peers,
  syncPercent,
  tier,
  scoreGrade,
  onClick,
}: NodeTierCardProps) {
  const styles = TIER_STYLES[tier];
  const client = getClientBadge(clientType);
  const isFeatured = tier === 'synced';

  return (
    <button
      type="button"
      onClick={onClick}
      className="relative overflow-hidden rounded-card border text-left transition-all duration-300 hover:-translate-y-1"
      style={{
        background: styles.gradient,
        borderColor: styles.border,
        boxShadow: isFeatured ? styles.glow : undefined,
      }}
    >
      {/* 2px gradient top bar */}
      <div className="h-[2px] w-full" style={{ background: styles.topBar }} />

      <div className="p-5">
        {/* Header: name + client badge */}
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h3
              className="font-mono text-sm font-medium truncate"
              style={{ color: 'var(--text-primary)' }}
              title={name}
            >
              {name}
            </h3>
            <span className="text-xs text-[var(--text-tertiary)]">{client.label}</span>
          </div>
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-card text-xs font-medium border whitespace-nowrap"
            style={{
              backgroundColor: `color-mix(in srgb, ${client.colorVar} 15%, transparent)`,
              color: client.colorVar,
              borderColor: `color-mix(in srgb, ${client.colorVar} 30%, transparent)`,
            }}
          >
            <span>{client.icon}</span>
            {client.label}
          </span>
        </div>

        {/* Block height */}
        <div className="mb-4">
          <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-1">
            Block Height
          </div>
          <div
            className="text-2xl font-mono-nums font-medium truncate"
            style={{ color: styles.text }}
          >
            {formatBlockHeight(blockHeight)}
          </div>
        </div>

        {/* Peers + Sync */}
        <div className="flex items-center justify-between mb-4">
          <div>
            <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-0.5">
              Peers
            </div>
            <div className="text-sm font-mono-nums text-[var(--text-primary)]">{peers}</div>
          </div>
          <div className="text-right">
            <div className="text-xs text-[var(--text-tertiary)] uppercase tracking-wider mb-0.5">
              Sync
            </div>
            <div className="text-sm font-mono-nums" style={{ color: styles.text }}>
              {syncPercent.toFixed(1)}%
            </div>
          </div>
        </div>

        {/* Sync progress bar for syncing nodes */}
        {tier === 'syncing' && (
          <div className="mb-4">
            <div className="h-1.5 w-full rounded-full bg-[var(--bg-hover)] overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{ width: `${Math.max(2, syncPercent)}%`, background: styles.topBar }}
              />
            </div>
          </div>
        )}

        {/* Footer: status + score grade */}
        <div className="flex items-center justify-between pt-3 border-t border-[var(--border-subtle)]">
          <div className="flex items-center gap-1.5 text-xs" style={{ color: styles.text }}>
            <Activity className={ICON_CARD} />
            <span className="font-medium uppercase tracking-wider">{styles.label}</span>
          </div>
          {scoreGrade && (
            <span
              className="inline-flex items-center justify-center w-7 h-5 rounded-xl text-xs font-mono font-medium"
              style={{
                backgroundColor: styles.badgeBg,
                color: styles.text,
              }}
              title={`Score grade: ${scoreGrade}`}
            >
              {scoreGrade.toUpperCase()}
            </span>
          )}
        </div>
      </div>
    </button>
  );
}
