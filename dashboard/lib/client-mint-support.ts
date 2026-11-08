/**
 * Curated client × node-sync-type minting support for net2040, mirroring the
 * hand-maintained matrix in go-ethereum tracker #1946 (XDCIndia/go-ethereum).
 *
 * net2040 is the multi-client XDPoS consensus test chain; the campaign goal is
 * every client minting durably in every node-sync-type. SkyNet's Clients matrix
 * already shows which nodes are PRESENT (count + chaindata size); this overlay
 * adds the curated answer to "is a seat of this client+type actually a MINTING
 * producer?" so coverage and regressions read at a glance without opening the
 * GitHub issue (#1248).
 *
 * ponytail: this is a curated snapshot, not live. Upgrade path (#1248): derive
 * `mint` live from XDPoS_getMasternodesByNumber ∩ recent block miners on the
 * net2040 RPC. Until then, bump MINT_SUPPORT_AS_OF whenever #1946 changes.
 */

/** Chain the curated matrix applies to (net2040). */
export const MINT_SUPPORT_CHAIN_ID = 2040;
/** Snapshot date of the #1946 state encoded below (keep current). */
export const MINT_SUPPORT_AS_OF = '2026-11-07';
/** Canonical source of truth for the matrix. */
export const MINT_SUPPORT_SOURCE = 'https://github.com/XDCIndia/go-ethereum/issues/1946';

/** The #1946 node-sync-type buckets. `pruned` covers pruned/full (non-archive). */
export type MintNodeType = 'archive' | 'pruned' | 'fast' | 'snap';

/**
 * - mint:     a masternode seat of this client+type produces blocks in the live rotation.
 * - follower: runs healthy at-tip for this type, but is not a producing seat.
 * - wip:      minting for this type is under active engineering (not yet durable).
 * - paused:   minting intentionally paused by the owner.
 */
export type MintStatus = 'mint' | 'follower' | 'wip' | 'paused';

/**
 * Keyed by parseClient() key (geth/reth/nethermind/erigon/besu/xone).
 * Snapshot of go-ethereum #1946 (pt.7, 2026-11-07): archive+pruned mint 4/6 —
 * geth/reth/nethermind/erigon mint both; besu archive under deep-dive; xOne
 * archive paused by owner. geth also mints fast; snap/fast run as followers.
 */
export const MINT_SUPPORT_2040: Record<string, Partial<Record<MintNodeType, MintStatus>>> = {
  geth: { pruned: 'mint', fast: 'mint', archive: 'mint', snap: 'follower' },
  reth: { pruned: 'mint', archive: 'mint', snap: 'follower' },
  nethermind: { pruned: 'mint', archive: 'mint', fast: 'follower', snap: 'follower' },
  erigon: { pruned: 'mint', archive: 'mint' },
  besu: { pruned: 'mint', archive: 'wip' },
  xone: { pruned: 'mint', archive: 'paused' },
};

/** Map a node's sync flags to a #1946 node-type bucket. */
export function mintNodeType(flags: {
  syncMode: string | null;
  gcMode: string | null;
  stateScheme: string | null;
}): MintNodeType {
  if (flags.gcMode === 'archive') return 'archive';
  if (flags.syncMode === 'snap') return 'snap';
  if (flags.syncMode === 'fast') return 'fast';
  // full / pruned / minimal (and unreported) all fold into the producing "pruned" bucket.
  return 'pruned';
}

/**
 * Curated minting status for (client, node-type) on net2040, or undefined when
 * off-chain or uncatalogued. Gated by chainId so the overlay only appears on
 * net2040, where the curated matrix is meaningful.
 */
export function mintStatusFor(
  chainId: number | null | undefined,
  clientKey: string,
  nodeType: MintNodeType,
): MintStatus | undefined {
  if (chainId !== MINT_SUPPORT_CHAIN_ID) return undefined;
  return MINT_SUPPORT_2040[clientKey]?.[nodeType];
}

/** Presentation for each status: label (tooltip/legend) + glyph + colour class. */
export const MINT_STATUS_META: Record<MintStatus, { label: string; glyph: string; cls: string }> = {
  mint: { label: 'Minting seat', glyph: '●', cls: 'text-emerald-500' },
  follower: { label: 'At-tip follower', glyph: '○', cls: 'text-[var(--accent-blue)]' },
  wip: { label: 'Minting in development', glyph: '◐', cls: 'text-amber-500' },
  paused: { label: 'Minting paused', glyph: '◌', cls: 'text-[var(--text-tertiary)]' },
};
