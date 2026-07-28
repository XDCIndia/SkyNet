'use client';

import { Layers, Zap, RotateCcw, TrendingUp } from 'lucide-react';
import { Term } from '@/components/ui/Glossary';
import { ICON_CARD } from '@/lib/design-tokens';
import { chainLabel, getChainConfig } from '@/lib/chains';

interface ConsensusPanelProps {
  epoch?: number;
  epochProgress?: number;
  v2Active?: boolean;
  round?: number;
  blockHeight?: number;
  chainId?: number;
}

// V2 hardfork activation blocks: legitimately chain-specific historical
// constants (not a registry field — a one-time activation height per chain,
// distinct from the ongoing epochLength/quorum config in lib/chains.ts).
// Chains without a known activation target simply show no V2 countdown
// (blocksToV2 stays null below) — never a gate on the rest of the panel.
const V2_MAINNET = 55296900;
const V2_APOTHEM = 455000;

export function ConsensusPanel({
  epoch,
  epochProgress,
  v2Active,
  round,
  blockHeight,
  chainId,
}: ConsensusPanelProps) {
  // Don't render if no consensus data
  if (epoch === undefined && epoch === null) return null;
  if (epoch == null && round == null && v2Active == null) return null;

  const progress = epochProgress ?? 0;
  const isMainnet = chainId === 50;
  const isApothem = chainId === 51;
  // #826: epoch length is a per-chain registry value (lib/chains.ts), not a
  // literal — every chain reported so far uses 900, but a future chain need
  // not, and this panel must render it correctly rather than assume.
  const EPOCH_SIZE = chainId != null ? getChainConfig(chainId).epochLength : 900;

  // For V1 nodes: compute blocks until V2 activation
  let blocksToV2: number | null = null;
  let v2Target: number | null = null;
  if (!v2Active && blockHeight != null) {
    if (isMainnet) {
      v2Target = V2_MAINNET;
      blocksToV2 = Math.max(0, V2_MAINNET - blockHeight);
    } else if (isApothem) {
      v2Target = V2_APOTHEM;
      blocksToV2 = Math.max(0, V2_APOTHEM - blockHeight);
    }
  }

  // Estimated epochs until V2 (for V1 nodes)
  const epochsToV2 = blocksToV2 != null ? Math.ceil(blocksToV2 / EPOCH_SIZE) : null;

  return (
    <div className="card-xdc">
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        </div>
        <div>
          <h2 className="text-base font-medium flex items-center gap-2"><Term name="xdpos">XDPoS</Term> Consensus <span className="ml-2 px-2 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></h2>
          <p className="text-xs text-[var(--text-muted)]"><Term name="epoch">Epoch</Term> progress &amp; protocol version</p>
        </div>

        {/* V1/V2 Badge */}
        <div className="ml-auto">
          {v2Active ? (
            <span className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20 rounded-xl text-sm font-medium">
              <Zap className="w-4 h-4" />
              XDPoS V2 Active
            </span>
          ) : (
            <span className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/20 rounded-xl text-sm font-medium">
              <Layers className="w-4 h-4" />
              XDPoS V1
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-5">
        {/* Epoch */}
        <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
              <Layers className="w-3 h-3 text-[var(--accent-blue)]" />
            </div>
            <span className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider"><Term name="epoch">Epoch</Term></span>
          </div>
          <div className="text-base font-medium font-mono-nums text-[var(--accent-blue)]">
            {epoch != null ? epoch.toLocaleString() : '—'}
          </div>
          {epochProgress != null && (
            <div className="text-xs text-[var(--text-muted)] mt-0.5">{epochProgress}% complete</div>
          )}
        </div>

        {/* Epoch Progress */}
        <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-xl bg-[var(--purple)]/10 flex items-center justify-center">
              <TrendingUp className="w-3 h-3 text-[var(--purple)]" />
            </div>
            <span className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">In-Epoch Block</span>
          </div>
          {epochProgress != null && blockHeight != null && epoch != null ? (
            <>
              <div className="text-base font-medium font-mono-nums text-[var(--purple)]">
                {(blockHeight % EPOCH_SIZE).toLocaleString()}
                <span className="text-sm font-normal text-[var(--text-muted)]"> / {EPOCH_SIZE}</span>
              </div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">block in epoch</div>
            </>
          ) : (
            <div className="text-base font-medium text-[var(--text-muted)]">—</div>
          )}
        </div>

        {/* Round (V2 only) */}
        <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-xl bg-[var(--success)]/10 flex items-center justify-center">
              <RotateCcw className="w-3 h-3 text-[var(--success)]" />
            </div>
            <span className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Round</span>
          </div>
          {v2Active ? (
            <>
              <div className="text-base font-medium font-mono-nums text-[var(--success)]">
                {round != null ? round.toLocaleString() : '—'}
              </div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">V2 consensus round</div>
            </>
          ) : (
            <>
              <div className="text-base font-medium text-[var(--text-muted)]">N/A</div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">V1 (no rounds)</div>
            </>
          )}
        </div>

        {/* Chain / Network */}
        <div className="bg-[var(--bg-hover)] rounded-xl p-4 border border-[var(--border-subtle)]">
          <div className="flex items-center gap-2 mb-2">
            <div className="w-6 h-6 rounded-xl bg-[var(--warning)]/10 flex items-center justify-center">
              <Zap className="w-3 h-3 text-[var(--warning)]" />
            </div>
            <span className="text-xs uppercase text-[var(--text-muted)] font-medium tracking-wider">Chain ID</span>
          </div>
          <div className="text-base font-medium font-mono-nums text-[var(--warning)]">
            {chainId ?? '—'}
          </div>
          <div className="text-xs text-[var(--text-muted)] mt-0.5">
            {chainId != null ? chainLabel(chainId) : 'Unknown Network'}
          </div>
        </div>
      </div>

      {/* Epoch Progress Bar */}
      {epochProgress != null && (
        <div className="mb-4">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-[var(--text-muted)]">
              Epoch {epoch != null ? epoch.toLocaleString() : '?'} Progress
            </span>
            <span className="text-xs font-mono text-[var(--accent-blue)]">{epochProgress}%</span>
          </div>
          <div className="w-full h-2.5 bg-[var(--bg-hover)] rounded-full overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{
                width: `${Math.min(100, progress)}%`,
                background: 'linear-gradient(90deg, var(--accent-blue) 0%, var(--success) 100%)',
              }}
            />
          </div>
          <div className="flex justify-between text-xs text-[var(--text-secondary)] mt-1">
            <span>Epoch start</span>
            <span>{EPOCH_SIZE} blocks</span>
          </div>
        </div>
      )}

      {/* V2 Activation Info (V1 nodes only) */}
      {!v2Active && blocksToV2 != null && v2Target != null && (
        <div className="p-3 bg-[var(--warning)]/5 border border-[var(--warning)]/20 rounded-xl">
          <div className="flex items-center gap-2 mb-1">
            <Zap className="w-4 h-4 text-[var(--warning)]" />
            <span className="text-sm font-medium text-[var(--warning)]">XDPoS V2 Activation</span>
          </div>
          <div className="text-xs text-[var(--text-secondary)] space-y-0.5">
            <div>Target block: <span className="font-mono text-[var(--text-primary)]">{v2Target.toLocaleString()}</span></div>
            {blockHeight != null && (
              <div>Current block: <span className="font-mono text-[var(--text-primary)]">{blockHeight.toLocaleString()}</span></div>
            )}
            <div>
              Remaining: <span className="font-mono text-[var(--warning)]">{blocksToV2.toLocaleString()} blocks</span>
              {epochsToV2 != null && (
                <span className="ml-1 text-[var(--text-muted)]">≈ {epochsToV2.toLocaleString()} epochs</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ConsensusPanel;
