import { listChains, getChainConfig } from '@/lib/chains';

/**
 * Block / transaction deep-links out to public explorers (#794, ADR-007).
 *
 * ADR-007 split block/tx lookup out of #374 and asked one question before any
 * indexing work: is deep-linking out sufficient? Measured against production,
 * the answer is yes, and the reasoning is worth recording because it is not
 * obvious from the issue text alone:
 *
 *  - `skynet.chain_blocks` holds 22,431 rows and `chain_transactions` 279,760 —
 *    but for only 2 distinct chains (50 and 51), on a rolling window. Those are
 *    exactly the two chains that HAVE a public explorer, so a local index buys
 *    nothing they cannot already answer, and answers it for less history.
 *  - Explorers cover all history, need no storage, and stay correct without a
 *    backfill job. The indexer would need to grow monotonically to compete.
 *  - For chains with no explorer (5151, 34093, 112233, ...) there is nothing to
 *    link to AND no indexed data either, so neither approach helps. Being
 *    explicit about that is better than a search box that silently returns
 *    nothing.
 *
 * So this module resolves a hash or block number to explorer URLs rather than
 * querying anything. No index, no migration, no scheduled job.
 */

/** A 32-byte hex hash — a transaction hash or a block hash. */
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
/** A 20-byte hex address. */
const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;
/** A bare decimal block number. Bounded so an absurd string is not treated as one. */
const BLOCK_NUMBER_RE = /^\d{1,12}$/;

export type ChainEntityKind = 'hash' | 'blockNumber' | 'address' | null;

/**
 * Classify a search term as a chain entity, or null when it is not one.
 *
 * Deliberately conservative: a 64-hex-char hash is reported as `hash` without
 * guessing transaction vs block, because the two are indistinguishable by shape
 * and explorers accept either on their respective paths. Callers get links for
 * both rather than a wrong single guess.
 */
export function classifyChainEntity(term: string): ChainEntityKind {
  const t = term.trim();
  if (!t) return null;
  if (HASH_RE.test(t)) return 'hash';
  if (ADDRESS_RE.test(t)) return 'address';
  if (BLOCK_NUMBER_RE.test(t)) return 'blockNumber';
  return null;
}

export interface ExplorerLink {
  chainId: number;
  chainName: string;
  /** 'transaction' | 'block' | 'address' — what this particular URL resolves. */
  kind: 'transaction' | 'block' | 'address';
  url: string;
}

/** Normalise XDC's `xdc`-prefixed addresses to the `0x` form explorers expect. */
function toHexAddress(value: string): string {
  return value.startsWith('xdc') ? `0x${value.slice(3)}` : value;
}

/**
 * Deep-links for a term, across every chain that has a known explorer.
 *
 * Returns [] when the term is not a chain entity, or when no chain in the
 * registry declares an explorer — never a fabricated URL. Chains without
 * `explorerBaseUrl` are skipped rather than guessed at, because a broken link
 * is worse than an absent one.
 */
export function explorerLinksFor(term: string, chainIds?: number[]): ExplorerLink[] {
  const kind = classifyChainEntity(term);
  if (!kind) return [];

  const t = term.trim();
  const chains = chainIds?.length
    ? chainIds.map(getChainConfig).filter((c) => c.explorerBaseUrl)
    : listChains().filter((c) => c.explorerBaseUrl);

  const links: ExplorerLink[] = [];
  for (const chain of chains) {
    const base = chain.explorerBaseUrl!.replace(/\/+$/, '');
    if (kind === 'hash') {
      // Indistinguishable by shape, so offer both rather than guessing wrong.
      links.push({ chainId: chain.chainId, chainName: chain.name, kind: 'transaction', url: `${base}/tx/${t}` });
      links.push({ chainId: chain.chainId, chainName: chain.name, kind: 'block', url: `${base}/block/${t}` });
    } else if (kind === 'blockNumber') {
      links.push({ chainId: chain.chainId, chainName: chain.name, kind: 'block', url: `${base}/block/${t}` });
    } else {
      links.push({
        chainId: chain.chainId,
        chainName: chain.name,
        kind: 'address',
        url: `${base}/address/${toHexAddress(t)}`,
      });
    }
  }
  return links;
}
